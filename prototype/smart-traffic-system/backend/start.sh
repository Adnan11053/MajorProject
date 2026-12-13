
#!/bin/bash
# Smart Traffic System — Backend Startup Script
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo "============================================="
echo "  Smart Traffic System — Detection Backend"
echo "============================================="

# Find Python
if command -v python3 >/dev/null 2>&1; then
    PYTHON=python3
elif command -v python >/dev/null 2>&1; then
    PYTHON=python
else
    echo "ERROR: Python not found. Install Python 3.8+."
    exit 1
fi

# Create virtual environment if missing
if [ ! -f "venv/bin/activate" ] && [ ! -f "venv/Scripts/activate" ]; then
    echo "[*] Creating virtual environment..."
    "$PYTHON" -m venv venv
fi

# Activate the correct environment
if [ -f "venv/bin/activate" ]; then
    source venv/bin/activate
elif [ -f "venv/Scripts/activate" ]; then
    source venv/Scripts/activate
else
    echo "ERROR: Could not create or locate the virtual environment."
    exit 1
fi

echo "[*] Virtual environment active"

# Install dependencies
echo "[*] Installing/verifying dependencies..."
python -m pip install --upgrade pip
python -m pip install -r requirements.txt

# Check for model
if [ ! -f "best.pt" ] && [ -f "../best.pt" ]; then
    echo "[*] Model found at ../best.pt"
fi

echo "[*] Starting Flask server on http://localhost:5050"
echo "[*] Press Ctrl+C to stop"
echo "---------------------------------------------"

export PORT=5050
python app.py
