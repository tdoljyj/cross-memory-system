// The least a running resident must give the frozen upgrader, and no more: machine.mjs#verifyPoll reads state\status.json's
// executor.state, node.probe.at and writtenAt (machine.mjs:383-395, resident-ports.mjs:100-104), and the pause the operation asks
// for is answered by the node itself (FakeResident.tick). The resident executor that used to be driven here was deleted with S8's
// train modules, so this fixture does the two things that remain: it answers the pause request through FakeResident and it writes
// the status view, taking a fresh role observation on every look at a running sequence — the probe the verify's "probe" condition
// asks for (a new one after each service restart). HALT is written by the fixture itself (FakeResident.isHalted), never here.
export function attachRoleProbe(env) {
  const probes = [];
  const engine = {
    calls: [],
    async runRoleProbe() {
      const probe = { ok: true, proof: { windowsTreeZero: true, serviceOriginalStopped: true },
        roleProbe: { result: 'not-held', code: 'ROLE_PROBE_NOT_HELD' },
        outcome: { status: 'BLOCKED', reason: 'ROLE_PROBE_NOT_HELD', sideEffects: 0, mayHavePublished: false },
        at: env.clock.now };
      probes.push(probe);
      return probe;
    },
    // The frozen upgrader may not start a scanning stage through the resident: these only record, so the assertion that saw no
    // stage or derive still sees the call if one ever happens.
    async runStage() { engine.calls.push(['stage']); throw new Error('the resident view runs no stage'); },
    async derive() { engine.calls.push(['derive']); throw new Error('the resident view runs no derive'); },
  };
  const base = env.resident.status.bind(env.resident);
  env.resident.status = async () => {
    if (env.resident.running) await engine.runRoleProbe();
    const view = await base();
    const probeAt = env.resident.running ? probes.at(-1)?.at ?? null : view.probeAt;
    return { ...view, probeAt };
  };
  return { engine, probes };
}
