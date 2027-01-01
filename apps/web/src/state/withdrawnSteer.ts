import { makeSteerWithdrawal } from "@t3tools/client-runtime/withdrawn-steer";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { orchestrationEnvironment } from "./orchestration";
import { environmentThreadDetails, threadEnvironment } from "./threads";

export const steerWithdrawal = makeSteerWithdrawal({
  registry: appAtomRegistry,
  withdraw: orchestrationEnvironment.withdrawSteer,
  promote: threadEnvironment.promoteQueuedRun,
  threadAtom: environmentThreadDetails.quietThreadAtom,
});
