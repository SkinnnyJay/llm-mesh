/** One metadata panel per actor role. */
import { Separator } from "@/components/ui/separator";
import type {
  LabClientActor,
  LabInferenceActor,
  LabNodeActor,
} from "@/lib/types";
import { fmtDuration, fmtMs } from "./format.js";
import { MetaRow, MetaSection } from "./Meta.js";

export function NodeMetadata({ actor }: { actor: LabNodeActor }) {
  return (
    <div className="space-y-4">
      <MetaSection title="Identity">
        <MetaRow label="labActorId" value={actor.id} />
        <MetaRow label="nodeId" value={actor.nodeId} />
        <MetaRow label="label" value={actor.label} />
        <MetaRow label="status" value={actor.status} />
        <MetaRow label="color" value={actor.color} />
        <MetaRow label="publicKey" value={actor.publicKey} />
      </MetaSection>
      <Separator />
      <MetaSection title="Bind">
        <MetaRow label="baseUrl" value={actor.baseUrl} />
        <MetaRow label="libp2pUrl" value={actor.libp2pUrl} />
        <MetaRow
          label="libp2pUrls"
          value={
            actor.libp2pUrls?.length
              ? actor.libp2pUrls.join("\n")
              : undefined
          }
        />
        <MetaRow label="dataDir" value={actor.dataDir} />
      </MetaSection>
      <Separator />
      <MetaSection title="Runtime">
        <MetaRow label="startedAt" value={fmtMs(actor.startedAtMs)} />
        <MetaRow label="uptime" value={fmtDuration(actor.uptimeMs)} />
        <MetaRow label="transport" value={actor.transport} />
        <MetaRow label="sessionCount" value={actor.sessionCount} />
        <MetaRow label="peerCount" value={actor.peerCount} />
      </MetaSection>
      <Separator />
      <MetaSection title="Policy / claims">
        <MetaRow label="trustProfile" value={actor.trustProfile} />
        <MetaRow label="executor" value={actor.executor} />
        <MetaRow
          label="executors"
          value={actor.executors?.join(", ")}
        />
        <MetaRow label="models" value={actor.models?.join(", ")} />
        <MetaRow label="protocol" value={actor.protocol} />
        <MetaRow
          label="toolExecuting"
          value={
            actor.toolExecuting === undefined
              ? undefined
              : String(actor.toolExecuting)
          }
        />
      </MetaSection>
      <Separator />
      <MetaSection title="Peers">
        <MetaRow label="peerIds" value={actor.peerIds?.join(", ")} />
        {actor.peers?.map((p) => (
          <MetaRow
            key={p.labActorId}
            label={p.labActorId}
            value={`${p.trustProfile} · ${p.baseUrl ?? "?"} · ${p.healthy === false ? "down" : "ok"}`}
          />
        ))}
      </MetaSection>
      <Separator />
      <MetaSection title="Profile / attestation">
        <MetaRow label="issuedAt" value={fmtMs(actor.issuedAtMs)} />
        <MetaRow label="expiresAt" value={fmtMs(actor.expiresAtMs)} />
        <MetaRow
          label="profileVerified"
          value={
            actor.profileVerified === undefined
              ? undefined
              : String(actor.profileVerified)
          }
        />
        <MetaRow
          label="attestation"
          value={
            actor.attestationPresent
              ? actor.attestationPlatform ?? "present"
              : actor.attestationPresent === false
                ? "absent"
                : undefined
          }
        />
      </MetaSection>
      <Separator />
      <MetaSection title="Lab">
        <MetaRow label="createdAt" value={fmtMs(actor.createdAtMs)} />
        <MetaRow label="restartCount" value={actor.restartCount} />
        <MetaRow label="inferenceActorId" value={actor.inferenceActorId} />
      </MetaSection>
    </div>
  );
}

export function ClientMetadata({ actor }: { actor: LabClientActor }) {
  return (
    <div className="space-y-4">
      <MetaSection title="Identity">
        <MetaRow label="labActorId" value={actor.id} />
        <MetaRow label="label" value={actor.label} />
        <MetaRow label="status" value={actor.status} />
        <MetaRow label="color" value={actor.color} />
      </MetaSection>
      <Separator />
      <MetaSection title="Gateway">
        <MetaRow label="gatewayId" value={actor.gatewayId} />
        <MetaRow label="gatewayNodeId" value={actor.gatewayNodeId} />
        <MetaRow label="gatewayBaseUrl" value={actor.gatewayBaseUrl} />
        <MetaRow label="gatewayLabel" value={actor.gatewayLabel} />
      </MetaSection>
      <Separator />
      <MetaSection title="Session">
        <MetaRow label="sessionId" value={actor.sessionId} />
        <MetaRow label="turnCount" value={actor.turnCount} />
        <MetaRow label="messageCount" value={actor.messageCount} />
      </MetaSection>
      <Separator />
      <MetaSection title="Traffic">
        <MetaRow label="lastRequestId" value={actor.lastRequestId} />
        <MetaRow
          label="lastLatency"
          value={
            actor.lastLatencyMs !== undefined
              ? `${actor.lastLatencyMs}ms`
              : undefined
          }
        />
        <MetaRow label="lastStage" value={actor.lastStage} />
        <MetaRow label="lastError" value={actor.lastError} />
      </MetaSection>
      <Separator />
      <MetaSection title="Lab previews">
        <MetaRow label="lastPrompt" value={actor.lastPromptPreview} />
        <MetaRow label="lastReply" value={actor.lastReplyPreview} />
        <MetaRow label="createdAt" value={fmtMs(actor.createdAtMs)} />
      </MetaSection>
    </div>
  );
}

export function InferenceMetadata({ actor }: { actor: LabInferenceActor }) {
  return (
    <div className="space-y-4">
      <MetaSection title="Inference">
        <MetaRow label="labActorId" value={actor.id} />
        <MetaRow label="label" value={actor.label} />
        <MetaRow label="status" value={actor.status} />
        <MetaRow label="executor" value={actor.executor} />
        <MetaRow label="createdAt" value={fmtMs(actor.createdAtMs)} />
      </MetaSection>
    </div>
  );
}
