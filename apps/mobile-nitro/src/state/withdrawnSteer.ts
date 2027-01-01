import { makeSteerWithdrawal } from "@t3tools/client-runtime/withdrawn-steer";

import { orchestrationEnvironment } from "./orchestration.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentThreadDetails, threadEnvironment } from "./threads.ts";

export const steerWithdrawal = makeSteerWithdrawal({
  registry: appAtomRegistry,
  withdraw: orchestrationEnvironment.withdrawSteer,
  promote: threadEnvironment.promoteQueuedRun,
  threadAtom: environmentThreadDetails.quietThreadAtom,
});
