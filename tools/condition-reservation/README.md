# Only Chat condition reservation

This opt-in, one-shot local monitor waits until both conditions are true:

1. A saved alternate Wi-Fi network is visible in a fresh CoreWLAN scan.
2. 35Closer reports a fresh state with no active AI job and no AI display protection.

It requires three consecutive positive observations (60-second interval), then creates a single read-only Only Chat schedule 90 seconds ahead. The scheduled prompt first checks that the sanitized condition evidence is still fresh and eligible. If a condition becomes false before the run, the monitor cancels the pending schedule. Sensor/API failures fail closed. Wi-Fi names, BSSIDs and credentials are never written to the evidence file or log. The evidence includes only allowlisted AutoWiFi decision counts, the latest event time, and a boolean indicating whether the observed connection identity changed.

The monitor never changes Wi-Fi or power settings. AutoWiFi remains responsible for its existing automatic selection behavior. The scheduled task only reads the condition record and reports what it proves; a genuine 35Closer sleep cycle must be verified from sleep/wake evidence after the Mac wakes. The scheduled task itself is brief and read-only, then the normal 35Closer idle countdown can resume.

## Install and use

From the Only Chat source checkout:

```sh
tools/condition-reservation/install.sh
node tools/condition-reservation/condition-reservation.js arm
node tools/condition-reservation/condition-reservation.js status
```

The installed LaunchAgent runs one scan every 60 seconds. It does not arm itself on login. Existing arm state survives an updater run.

To stop the reservation and remove its LaunchAgent:

```sh
tools/condition-reservation/uninstall.sh
```

Uninstall preserves the state/evidence directory so a pending or completed result can be reviewed. It cancels only the schedule ID created by this reservation. Re-arm by running the explicit `arm` command.

To reinstall the LaunchAgent while preserving the current armed reservation:

```sh
tools/condition-reservation/reinstall.sh
```

State is stored at `~/Library/Application Support/Only Chat/condition-reservation/` with owner-only permissions. Only Chat must be open and its local schedule API available when the conditions become true. If it is unavailable, no schedule is created; the monitor logs a sanitized error and will retry on its next interval while armed.
