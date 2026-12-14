"""CPU and RAM status for Umbra: reads Windows CIM/WMI (no extra Python packages).

Used by the voice servers' GET /system endpoint, and by gpu_server.py on its own.

Metrics reported:
    ram_used_gb / ram_total_gb   physical memory in use / installed
    cpu_util                     total processor time, percent
    cpu_speed_mhz                current processor frequency
    cpu_temp                     degrees C, or None when no sensor source is available

CPU temperature note: Windows exposes no CPU temperature through performance
counters or standard WMI on most consumer boards (this PC's AMD Ryzen 5 4600G
included). cpu_temp is only filled when LibreHardwareMonitor is running with its
WMI publishing option on; otherwise it is None and the panel shows "--". It is
never a guessed number.
"""
import json, subprocess, threading, time

_lock = threading.Lock()
_cache = (0.0, None)
_NOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

_PS = (
    # One PowerShell probe that returns a single JSON object. WMI/CIM reads work
    # from a normal (non-elevated) token, unlike the raw PDH performance counters.
    "$o=[ordered]@{"
    "cpu_util=$null;cpu_speed_mhz=$null;ram_avail_mb=$null;ram_total_mb=$null;cpu_temp=$null};"
    "try{$p=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \"Name='_Total'\";"
    "$o.cpu_util=[double]$p.PercentProcessorTime}catch{};"
    "try{$i=Get-CimInstance Win32_Processor;"
    "$o.cpu_speed_mhz=[double]($i|Measure-Object CurrentClockSpeed -Average).Average}catch{};"
    "try{$os=Get-CimInstance Win32_OperatingSystem;"
    "$o.ram_avail_mb=[double]$os.FreePhysicalMemory/1024;"
    "$o.ram_total_mb=[double]$os.TotalVisibleMemorySize/1024}catch{};"
    "try{$s=Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor "
    "-Filter \"SensorType='Temperature'\" -ErrorAction Stop|"
    "Where-Object{$_.Name -match 'CPU|Package|Tctl|Tdie'}|Select-Object -First 1;"
    "if($s){$o.cpu_temp=[double]$s.Value}}catch{};"
    "$o|ConvertTo-Json -Compress"
)


def _num(v):
    try:
        f = float(v)
        return f if f == f else None  # drop NaN
    except (TypeError, ValueError):
        return None


def read():
    """Latest CPU/RAM stats as a dict, cached for 1 s so many viewers don't each probe WMI."""
    global _cache
    with _lock:
        t, data = _cache
        if data is not None and time.time() - t < 1.0:
            return data

        cpu_util = cpu_speed = ram_avail = ram_total = cpu_temp = None
        try:
            out = subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", _PS],
                capture_output=True, text=True, timeout=12,
                creationflags=_NOW).stdout.strip()
            j = json.loads(out[out.index("{"):]) if "{" in out else {}
            cpu_util = _num(j.get("cpu_util"))
            cpu_speed = _num(j.get("cpu_speed_mhz"))
            ram_avail = _num(j.get("ram_avail_mb"))
            ram_total = _num(j.get("ram_total_mb"))
            cpu_temp = _num(j.get("cpu_temp"))
            if cpu_temp is not None and not (0 < cpu_temp < 130):
                cpu_temp = None
        except Exception:
            pass

        if ram_total is not None and ram_avail is not None:
            ram_used = max(0.0, ram_total - ram_avail) / 1024.0
            ram_total_gb = ram_total / 1024.0
        else:
            ram_used = None
            ram_total_gb = (ram_total / 1024.0) if ram_total is not None else None

        data = {
            "ok": cpu_util is not None or ram_total_gb is not None,
            "time": time.time(),
            "cpu_util": cpu_util,          # percent
            "cpu_speed_mhz": cpu_speed,    # MHz
            "cpu_temp": cpu_temp,          # C or None
            "ram_used_gb": ram_used,
            "ram_total_gb": ram_total_gb,
        }
        _cache = (time.time(), data)
        return data


if __name__ == "__main__":
    print(json.dumps(read(), indent=2))
