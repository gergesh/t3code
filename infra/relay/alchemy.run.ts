// oxlint-disable effecttsgo/layer-merge-all-with-dependencies -- Alchemy provider helpers expose framework-owned any requirements.
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { PublishClientConfig } from "./src/clientConfig.ts";
import { AnnotateDeploy } from "./src/deployAnnotation.ts";
import { PublishRelayUrl, SelfHostedObservability } from "./src/durable/selfHosting.ts";
import { MobileSourceMapsUploadCredentials } from "./src/observability.ts";
import { isPreviewStage } from "./src/previewStages.ts";
import { PreviewTunnelSweep, PreviewTunnelSweepProvider } from "./src/previewTunnelSweep.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./src/zone.ts";
import * as RelayWorker from "./src/durable/worker.ts";

export default Alchemy.Stack(
  "T3CodeRelay",
  {
    providers: Layer.mergeAll(
      Axiom.providers(),
      Cloudflare.providers(),
      PreviewTunnelSweepProvider(),
    ),
    // Self-hosted stages keep Alchemy state unsealed in Cloudflare, as the first deploy did; sealing
    // needs infra/state-key's AWS KMS key.
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const managedEndpointZone = yield* ManagedEndpointZone.pipe(Effect.orDie);
    const relayApiZone = yield* RelayApiZone.pipe(Effect.orDie);
    const { axiom: axiomObservability, mobileSourceMaps } = yield* SelfHostedObservability;
    const observability = Option.getOrUndefined(axiomObservability);
    const mobileSourceMapsUploadCredentials = yield* MobileSourceMapsUploadCredentials;
    const api = yield* RelayWorker.Api;
    if (isPreviewStage(stage)) {
      const { managedEndpointZoneName } = yield* RelayDeploymentConfig;
      yield* PreviewTunnelSweep("PreviewTunnelSweep", {
        stage,
        tunnelZoneName: managedEndpointZoneName,
        workerName: api.workerName,
      });
    }
    if (observability === undefined) {
      yield* PublishRelayUrl({ url: api.url });
    } else {
      yield* AnnotateDeploy({
        stage,
        versionId: api.versionId,
        datasets: [observability.traces.name],
      });
      yield* PublishClientConfig({
        url: api.url,
        mobileTracingUrl: observability.traces.otelTracesEndpoint,
        mobileTracingDataset: observability.traces.name,
        mobileTracingToken: Output.map(observability.mobileIngestToken.token, Redacted.value),
        clientTracingUrl: observability.traces.otelTracesEndpoint,
        clientTracingDataset: observability.traces.name,
        clientTracingToken: Output.map(observability.clientIngestToken.token, Redacted.value),
      });
    }

    return {
      workerName: api.workerName,
      url: api.url,
      relayApiZoneId: relayApiZone.zoneId,
      managedEndpointZoneId: managedEndpointZone.zoneId,
      ...(observability && {
        mobileTracingUrl: observability.traces.otelTracesEndpoint,
        mobileTracingDataset: observability.traces.name,
        mobileTracingToken: observability.mobileIngestToken.token,
        clientTracingUrl: observability.traces.otelTracesEndpoint,
        clientTracingDataset: observability.traces.name,
        clientTracingToken: observability.clientIngestToken.token,
        mobileLogsDataset: observability.mobileLogs.name,
        mobileMetricsDataset: observability.mobileMetrics.name,
      }),
      mobileSourceMapsBucket: mobileSourceMaps.bucketName,
      // The MOBILE_SOURCEMAPS_R2 secret for GitHub Actions and EAS Build.
      mobileSourceMapsUploadCredentials,
    };
  }).pipe(Effect.provide(RelayWorker.layer)),
);
