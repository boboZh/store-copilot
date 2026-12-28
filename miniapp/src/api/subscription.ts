const whitelist = ['FOOD_SAFETY_DISPATCH', 'VERIFY_PENDING', 'OVERDUE_ALERT'] as const;
type Scene = (typeof whitelist)[number];
interface Simulator {
  templates: Partial<Record<Scene, string>>;
  request(input: {
    tenantId: string;
    membershipId: string;
    tmplIds: string[];
    complete: () => void;
  }): void;
}
// No platform adapter is installed in M8. Only a test harness can supply a simulator.
let simulation: Simulator | undefined;
let pending: symbol | undefined;
export function installSimulation(adapter?: Simulator) {
  simulation = adapter;
  pending = undefined;
}
function templates(scenes: readonly string[]) {
  const ids = whitelist
    .filter((scene) => scenes.includes(scene))
    .map((scene) => simulation?.templates[scene]?.trim())
    .filter((id): id is string => !!id);
  return [...new Set(ids)];
}
export function canSubscribe(scenes: readonly string[]) {
  return !!simulation && templates(scenes).length > 0;
}
export function requestReminders(
  scenes: readonly string[],
  tenantId: string,
  membershipId: string,
) {
  if (pending || !simulation || !tenantId || !membershipId) return;
  const tmplIds = templates(scenes);
  if (!tmplIds.length) return;
  const ticket = Symbol();
  pending = ticket;
  // Completion never creates consent, nor does a late callback clear a newer prompt.
  function complete() {
    if (pending === ticket) pending = undefined;
  }
  try {
    simulation.request({ tenantId, membershipId, tmplIds, complete });
  } catch {
    complete();
  }
}
