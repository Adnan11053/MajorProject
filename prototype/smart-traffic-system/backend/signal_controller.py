"""
Live Adaptive Traffic Signal Controller implementing Algorithm.py
(Max-Pressure + Aging + Gap-Out + Hard Starvation Cap + Downstream Spillback
+ Emergency Preemption with Immediate Exit Drop + Empty-Lane Skipping)
across the connected South Mumbai junction network.
"""
from __future__ import annotations

import logging
import math
import threading
import time
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Set, Tuple

from south_mumbai_graph import JUNCTION_BY_ID, SOUTH_MUMBAI_JUNCTIONS

logger = logging.getLogger("signal_control")

ARM_ANGLES = {
    "N":  -90.0,
    "NE": -45.0,
    "E":    0.0,
    "SE":  45.0,
    "S":   90.0,
    "SW": 135.0,
    "W":  180.0,
    "NW": -135.0,
}


@dataclass
class ControlParams:
    min_green_sec: float = 6.0
    max_green_sec: float = 45.0
    all_red_clearance_sec: float = 2.0
    gap_out_threshold_sec: float = 2.5
    w_veh: float = 1.0
    w_down: float = 0.8
    w_age: float = 0.25
    w_max_wait_sec: float = 60.0
    saturation_flow_rate: float = 1.6          # weighted score discharged per green sec
    max_preemption_hold_sec: float = 45.0
    post_emergency_cooldown_sec: float = 8.0
    low_traffic_after_emerg: float = 12.0      # if queue below this after EV leaves, switch immediately


@dataclass
class Phase:
    phase_id: str
    movements: Set[str]


@dataclass
class ApproachState:
    approach_id: str
    movement_id: str
    vehicle_count: int = 0
    queue_length: float = 0.0                  # class-weighted score (local demand)
    sim_overflow: float = 0.0                  # vehicles received from upstream junctions
    downstream_queue: float = 0.0              # neighbor queue on the link this movement feeds
    wait_since_green: float = 0.0
    cooldown_until: float = 0.0
    feed_healthy: bool = True
    emergency_vehicle_present: bool = False
    class_counts: Dict[str, int] = field(default_factory=dict)
    has_media: bool = False
    media_type: str = "none"                   # "none" | "image" | "video" | "generated"
    last_updated: float = field(default_factory=time.time)

    @property
    def effective_queue(self) -> float:
        return round(max(0.0, self.queue_length + self.sim_overflow), 2)


def compute_pressure(state: ApproachState, params: ControlParams, now: float) -> float:
    """
    Max-Pressure with aging and downstream spillback penalty:
      pressure = w_veh * queue - w_down * downstream_queue + w_age * wait_since_green
    Empty lanes with no emergency have 0 priority so non-empty lanes are served first.
    """
    q = state.effective_queue
    if q <= 0.0 and not state.emergency_vehicle_present:
        return -1e6
    if now < state.cooldown_until and not state.emergency_vehicle_present:
        return -500.0 + params.w_age * state.wait_since_green
    return (
        params.w_veh * q
        - params.w_down * state.downstream_queue
        + params.w_age * state.wait_since_green
    )


def _opposite_exit_arm(arms: List[str], in_arm: str) -> Optional[str]:
    """Find the straight-through exit arm opposite to an incoming arm."""
    if in_arm not in ARM_ANGLES or len(arms) < 2:
        return None
    target_angle = (ARM_ANGLES[in_arm] + 180.0 + 180.0) % 360.0 - 180.0
    best_arm = None
    best_diff = 999.0
    for candidate in arms:
        if candidate == in_arm or candidate not in ARM_ANGLES:
            continue
        diff = abs(((ARM_ANGLES[candidate] - target_angle + 180.0) % 360.0) - 180.0)
        if diff < best_diff:
            best_diff = diff
            best_arm = candidate
    return best_arm


class JunctionController:
    def __init__(self, junction_meta: dict, params: Optional[ControlParams] = None):
        self.meta = junction_meta
        self.junction_id = junction_meta["id"]
        self.arms: List[str] = list(junction_meta["arms"])
        self.params = params or ControlParams()
        self.phases: List[Phase] = [Phase(arm, {arm}) for arm in self.arms]
        self.states: Dict[str, ApproachState] = {
            arm: ApproachState(approach_id=arm, movement_id=arm) for arm in self.arms
        }

        self.current_phase: Optional[Phase] = None
        self.phase_state: str = "green"        # "green" | "all_red"
        self.phase_start_time: float = time.time()
        self.clearance_end_time: float = 0.0
        self.last_arrival_time: float = time.time()
        self.computed_duration: float = self.params.min_green_sec

        self.preempted: bool = False
        self.preemption_start: float = 0.0
        self.prev_ev_arms: Set[str] = set()

        # TomTom macro traffic metrics for this junction
        self.tomtom_data: dict = {
            "current_speed": None,
            "free_flow_speed": None,
            "ratio": 100,
            "congestion_factor": 1.0,
            "updated_at": None,
        }
        self.event_log: List[dict] = []

    def log_event(self, message: str, kind: str = "info") -> None:
        self.event_log.insert(0, {
            "ts": time.strftime("%H:%M:%S"),
            "kind": kind,
            "message": message,
        })
        if len(self.event_log) > 40:
            self.event_log = self.event_log[:40]

    def update_state(self, arm: str, **kwargs) -> None:
        if arm not in self.states:
            return
        st = self.states[arm]
        for k, v in kwargs.items():
            if hasattr(st, k):
                setattr(st, k, v)
        st.last_updated = time.time()

    def _compute_green_duration(self, phase: Phase) -> float:
        q = sum(self.states[m].effective_queue for m in phase.movements if m in self.states)
        if q <= 0.0:
            return self.params.min_green_sec
        tt_factor = self.tomtom_data.get("congestion_factor") or 1.0
        raw = self.params.min_green_sec + (q * tt_factor) / max(0.3, self.params.saturation_flow_rate)
        return round(max(self.params.min_green_sec, min(self.params.max_green_sec, raw)), 1)

    def _select_next_phase(self, now: float, exclude_arm: Optional[str] = None) -> Phase:
        # 1. Hard starvation cap: only for non-empty movements
        starved = [
            m for m, s in self.states.items()
            if s.wait_since_green > self.params.w_max_wait_sec
            and (s.effective_queue > 0.0 or s.emergency_vehicle_present)
            and m != exclude_arm
        ]
        if starved:
            starved.sort(key=lambda m: self.states[m].wait_since_green, reverse=True)
            chosen_arm = starved[0]
            self.log_event(
                f"Starvation cap forced {chosen_arm} (waited {self.states[chosen_arm].wait_since_green:.0f}s)",
                "warn",
            )
            return next(p for p in self.phases if chosen_arm in p.movements)

        # 2. Max-Pressure selection among available phases
        candidates = [p for p in self.phases if exclude_arm is None or exclude_arm not in p.movements]
        if not candidates:
            candidates = self.phases
        scored = [
            (sum(compute_pressure(self.states[m], self.params, now) for m in p.movements), p)
            for p in candidates
        ]
        scored.sort(key=lambda x: x[0], reverse=True)
        return scored[0][1]

    def _transition_to(self, phase: Phase, reason: str = "") -> None:
        now = time.time()
        if self.current_phase is not None and self.current_phase.phase_id == phase.phase_id:
            return
        for m in phase.movements:
            self.states[m].wait_since_green = 0.0
        self.current_phase = phase
        self.phase_state = "all_red"
        self.phase_start_time = now
        self.clearance_end_time = now + self.params.all_red_clearance_sec
        self.last_arrival_time = now
        self.computed_duration = self._compute_green_duration(phase)
        if reason:
            self.log_event(f"Signal → {phase.phase_id} ({reason})", "phase")

    def tick(self, dt: float = 1.0) -> Tuple[Optional[str], float]:
        """
        Advance controller by dt seconds.
        Returns (active_green_arm_if_discharging, discharged_weighted_amount).
        """
        now = time.time()
        discharged_arm: Optional[str] = None
        discharged_amount: float = 0.0

        # Track emergency vehicles currently present
        ev_arms = {m for m, s in self.states.items() if s.emergency_vehicle_present}
        exited_ev_arms = self.prev_ev_arms - ev_arms
        self.prev_ev_arms = set(ev_arms)

        # 0. Handle all-red safety clearance
        if self.phase_state == "all_red":
            if now >= self.clearance_end_time:
                self.phase_state = "green"
                self.phase_start_time = now
                self.last_arrival_time = now
            return None, 0.0

        # 1. Emergency preemption (highest pressure emergency arm first)
        if ev_arms:
            best_ev_arm = max(ev_arms, key=lambda m: compute_pressure(self.states[m], self.params, now))
            target_phase = next(p for p in self.phases if best_ev_arm in p.movements)
            if self.current_phase is None or self.current_phase.phase_id != target_phase.phase_id:
                self._transition_to(target_phase, reason=f"🚨 Emergency vehicle on {best_ev_arm}")
                self.preempted = True
                self.preemption_start = now
                return None, 0.0
            self.preempted = True
            if self.preemption_start == 0.0:
                self.preemption_start = now
            # If preemption held too long AND another lane is starving, release
            if (now - self.preemption_start) > self.params.max_preemption_hold_sec and len(ev_arms) == 1:
                other_busy = any(
                    m not in ev_arms and s.wait_since_green > self.params.w_max_wait_sec and s.effective_queue > 0
                    for m, s in self.states.items()
                )
                if other_busy:
                    self.preempted = False
                    nxt = self._select_next_phase(now, exclude_arm=best_ev_arm)
                    self._transition_to(nxt, reason="Max preemption hold exceeded")
                    return None, 0.0

        # 2. Immediate emergency exit handling:
        #    When emergency vehicle exits active lane and remaining traffic is light (or another lane has pressure),
        #    immediately drop that lane to red with a brief cooldown so heavier lanes clear first.
        if self.preempted and not ev_arms and self.current_phase is not None:
            active_arm = next(iter(self.current_phase.movements))
            if active_arm in exited_ev_arms or not self.states[active_arm].emergency_vehicle_present:
                self.preempted = False
                st = self.states[active_arm]
                other_busy = [
                    m for m, s in self.states.items()
                    if m != active_arm and s.effective_queue > 0.0
                ]
                if other_busy and st.effective_queue < self.params.low_traffic_after_emerg:
                    st.cooldown_until = now + self.params.post_emergency_cooldown_sec
                    st.wait_since_green = 0.0
                    nxt = self._select_next_phase(now, exclude_arm=active_arm)
                    self._transition_to(
                        nxt,
                        reason=f"EV exited {active_arm} (low queue {st.effective_queue:.1f}) → switched to {nxt.phase_id}",
                    )
                    return None, 0.0
                elif other_busy:
                    self.log_event(
                        f"EV exited {active_arm}; heavy queue ({st.effective_queue:.1f}) remains",
                        "info",
                    )

        # 3. Bootstrap first phase
        if self.current_phase is None:
            first_phase = self._select_next_phase(now)
            self._transition_to(first_phase, reason="Initial phase")
            return None, 0.0

        active_arm = next(iter(self.current_phase.movements))
        active_state = self.states[active_arm]
        elapsed_green = now - self.phase_start_time

        # Discharge traffic while green
        if active_state.effective_queue > 0.0:
            self.last_arrival_time = now
            discharge = min(active_state.effective_queue, self.params.saturation_flow_rate * dt)
            # Drain overflow first, then base queue if simulation running
            if active_state.sim_overflow > 0.0:
                from_ovf = min(active_state.sim_overflow, discharge)
                active_state.sim_overflow = max(0.0, active_state.sim_overflow - from_ovf)
            discharged_arm = active_arm
            discharged_amount = discharge

        # 4. Decide whether to end current green (skip empty lane, gap-out, or max green)
        other_has_traffic = any(
            m != active_arm and (s.effective_queue > 0.0 or s.emergency_vehicle_present)
            for m, s in self.states.items()
        )
        empty_and_others_waiting = (
            active_state.effective_queue <= 0.0
            and not active_state.emergency_vehicle_present
            and other_has_traffic
            and elapsed_green >= 2.0
        )
        gapped_out = (
            elapsed_green >= self.params.min_green_sec
            and (now - self.last_arrival_time) >= self.params.gap_out_threshold_sec
            and other_has_traffic
        )
        max_reached = elapsed_green >= self.computed_duration and other_has_traffic

        if not ev_arms and (empty_and_others_waiting or gapped_out or max_reached):
            active_state.wait_since_green = 0.0
            nxt = self._select_next_phase(now)
            if nxt.phase_id != self.current_phase.phase_id:
                reason = (
                    f"{active_arm} empty — skipped" if empty_and_others_waiting
                    else f"{active_arm} gapped out" if gapped_out
                    else f"{active_arm} green complete"
                )
                self._transition_to(nxt, reason=reason)
                return discharged_arm, discharged_amount

        # 5. Age all non-green non-empty movements
        for m, s in self.states.items():
            if m != active_arm:
                if s.effective_queue > 0.0 or s.emergency_vehicle_present:
                    s.wait_since_green += dt
                else:
                    s.wait_since_green = 0.0

        return discharged_arm, discharged_amount

    def get_snapshot(self) -> dict:
        now = time.time()
        active_arm = next(iter(self.current_phase.movements)) if self.current_phase else self.arms[0]
        if self.phase_state == "all_red":
            remaining = max(0.0, self.clearance_end_time - now)
        else:
            remaining = max(0.0, self.computed_duration - (now - self.phase_start_time))

        pressures = {
            arm: round(compute_pressure(self.states[arm], self.params, now), 2)
            for arm in self.arms
        }
        sorted_arms = sorted(self.arms, key=lambda a: (
            1 if self.states[a].emergency_vehicle_present else 0,
            pressures[a],
        ), reverse=True)

        arm_snapshots = {}
        total_vehicles = 0
        total_score = 0.0
        has_emergency = False
        for arm in self.arms:
            st = self.states[arm]
            total_vehicles += st.vehicle_count
            total_score += st.effective_queue
            if st.emergency_vehicle_present:
                has_emergency = True
            arm_snapshots[arm] = {
                "arm": arm,
                "vehicle_count": st.vehicle_count,
                "weighted_score": st.effective_queue,
                "local_score": round(st.queue_length, 2),
                "upstream_inflow": round(st.sim_overflow, 2),
                "downstream_queue": round(st.downstream_queue, 2),
                "pressure": pressures[arm],
                "wait_since_green": round(st.wait_since_green, 1),
                "has_emergency": st.emergency_vehicle_present,
                "class_counts": st.class_counts,
                "has_media": st.has_media,
                "media_type": st.media_type,
                "cooldown": now < st.cooldown_until,
            }

        ev_arms = [a for a in self.arms if self.states[a].emergency_vehicle_present]
        return {
            "id": self.junction_id,
            "name": self.meta["name"],
            "lat": self.meta["lat"],
            "lon": self.meta["lon"],
            "ways": self.meta["ways"],
            "note": self.meta["note"],
            "arms": self.arms,
            "neighbors": self.meta.get("neighbors", {}),
            "active_arm": active_arm,
            "phase_state": self.phase_state,
            "remaining_sec": round(remaining, 1),
            "computed_duration": self.computed_duration,
            "phase_order": sorted_arms,
            "emergency_preempt": len(ev_arms) > 0,
            "emergency_arms": ev_arms,
            "total_vehicles": total_vehicles,
            "total_score": round(total_score, 2),
            "has_emergency": has_emergency,
            "tomtom": self.tomtom_data,
            "approaches": arm_snapshots,
            "events": self.event_log[:12],
        }


class NetworkCoordinator:
    """Manages all connected South Mumbai JunctionControllers and downstream spillback."""

    def __init__(self):
        self.lock = threading.Lock()
        self.controllers: Dict[str, JunctionController] = {
            j["id"]: JunctionController(j) for j in SOUTH_MUMBAI_JUNCTIONS
        }
        self.sim_running: bool = False
        self.last_tick: float = time.time()

    def get_controller(self, jid: str) -> Optional[JunctionController]:
        return self.controllers.get(jid)

    def _sync_downstream_queues(self) -> None:
        """Update every arm's downstream_queue from its connected neighbor + TomTom congestion."""
        for jid, ctrl in self.controllers.items():
            neighbors = ctrl.meta.get("neighbors", {})
            for in_arm, st in ctrl.states.items():
                exit_arm = _opposite_exit_arm(ctrl.arms, in_arm)
                down_q = 0.0
                if exit_arm and exit_arm in neighbors:
                    link = neighbors[exit_arm]
                    nbr = self.controllers.get(link["target_id"])
                    if nbr and link["target_arm"] in nbr.states:
                        nbr_st = nbr.states[link["target_arm"]]
                        tt_factor = nbr.tomtom_data.get("congestion_factor") or 1.0
                        down_q = nbr_st.effective_queue * tt_factor
                else:
                    # Edge road: use local TomTom congestion penalty if congested
                    tt_factor = ctrl.tomtom_data.get("congestion_factor") or 1.0
                    if tt_factor > 1.05:
                        down_q = (tt_factor - 1.0) * 20.0
                st.downstream_queue = round(down_q, 2)

    def step_all(self, dt: float = 1.0) -> None:
        with self.lock:
            self._sync_downstream_queues()
            # Step each junction and propagate discharged traffic to downstream neighbor
            transfers: List[Tuple[str, str, float, str]] = []
            for jid, ctrl in self.controllers.items():
                discharged_arm, amount = ctrl.tick(dt=dt)
                if discharged_arm and amount > 0.0:
                    exit_arm = _opposite_exit_arm(ctrl.arms, discharged_arm)
                    neighbors = ctrl.meta.get("neighbors", {})
                    if exit_arm and exit_arm in neighbors:
                        link = neighbors[exit_arm]
                        transfers.append((link["target_id"], link["target_arm"], amount * 0.45, f"{jid}:{discharged_arm}"))

            for target_id, target_arm, inflow, _src in transfers:
                nbr = self.controllers.get(target_id)
                if nbr and target_arm in nbr.states:
                    nbr.states[target_arm].sim_overflow = min(
                        40.0, nbr.states[target_arm].sim_overflow + inflow
                    )

    def get_network_summary(self) -> dict:
        with self.lock:
            self._sync_downstream_queues()
            return {
                "sim_running": self.sim_running,
                "junctions": {
                    jid: ctrl.get_snapshot() for jid, ctrl in self.controllers.items()
                },
            }
