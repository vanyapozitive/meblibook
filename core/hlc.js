// Hybrid logical clock: {ts, c, dev}. Monotonic per device even if the wall clock jumps back,
// and moves past any stamp seen from other devices, so a phone with a wrong clock cannot
// silently win every later edit by more than its own drift.
export function createHLC(deviceId, wallNow = () => Date.now()) {
  let last = { ts: 0, c: 0, dev: deviceId };
  return {
    now() {
      const w = wallNow();
      last = w > last.ts ? { ts: w, c: 0, dev: deviceId } : { ts: last.ts, c: last.c + 1, dev: deviceId };
      return { ...last };
    },
    receive(remote) {
      if (!remote) return;
      const w = wallNow();
      const ts = Math.max(w, last.ts, remote.ts);
      let c;
      if (ts === last.ts && ts === remote.ts) c = Math.max(last.c, remote.c) + 1;
      else if (ts === last.ts) c = last.c + 1;
      else if (ts === remote.ts) c = remote.c + 1;
      else c = 0;
      last = { ts, c, dev: deviceId };
    },
    peek() { return { ...last }; },
    restore(stamp) { if (stamp && compareHLC(stamp, last) > 0) last = { ts: stamp.ts, c: stamp.c, dev: deviceId }; }
  };
}

// total order: ts, then counter, then device id (deterministic tie-break)
export function compareHLC(a, b) {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.c !== b.c) return a.c < b.c ? -1 : 1;
  if (a.dev === b.dev) return 0;
  return a.dev < b.dev ? -1 : 1;
}

export function hlcKey(h) { return h ? h.ts + ':' + h.c + ':' + h.dev : ''; }
