"""GPU status for Umbra: reads nvidia-smi (no extra Python packages needed).

Used by the voice servers' GET /gpu endpoint, and by gpu_server.py on its own.
"""
import os, shutil, subprocess, threading, time

FIELDS = ["name", "utilization.gpu", "memory.used", "memory.total", "temperature.gpu",
          "fan.speed", "power.draw", "power.limit", "clocks.gr"]
KEYS = ["name", "util", "mem_used", "mem_total", "temp", "fan", "power", "power_limit", "clock"]

_lock = threading.Lock()
_cache = (0.0, None)


def _smi():
    exe = shutil.which("nvidia-smi")
    if not exe:
        for p in (r"C:\Windows\System32\nvidia-smi.exe",
                  r"C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe"):
            if os.path.exists(p):
                return p
    return exe


def read():
    """Latest stats as a dict, cached for 1 s so many viewers don't each run nvidia-smi."""
    global _cache
    with _lock:
        t, data = _cache
        if data is not None and time.time() - t < 1.0:
            return data
        exe = _smi()
        if not exe:
            data = {"ok": False, "error": "nvidia-smi not found"}
        else:
            try:
                out = subprocess.run(
                    [exe, "--query-gpu=" + ",".join(FIELDS), "--format=csv,noheader,nounits"],
                    capture_output=True, text=True, timeout=5,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
                gpus = []
                for line in out.strip().splitlines():
                    vals = [v.strip() for v in line.split(",")]
                    g = {}
                    for k, v in zip(KEYS, vals):
                        if k == "name":
                            g[k] = v
                        else:
                            try:
                                g[k] = float(v)
                            except ValueError:
                                g[k] = None   # "[N/A]" on some cards (e.g. fan on laptops)
                    gpus.append(g)
                data = {"ok": bool(gpus), "time": time.time(), "gpus": gpus}
                if not gpus:
                    data["error"] = "no GPU reported"
            except Exception as e:
                data = {"ok": False, "error": str(e)}
        _cache = (time.time(), data)
        return data
