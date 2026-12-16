import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import type { LabActor } from "@/lib/types";
import { ClientMetadata, InferenceMetadata, NodeMetadata } from "./ActorMetadata.js";

function ActorBadges({ actor }: { actor: LabActor }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Badge style={{ borderColor: actor.color }}>{actor.id}</Badge>
      {actor.role === "node" && actor.trustProfile ? <Badge>{actor.trustProfile}</Badge> : null}
      {actor.role !== "client" && actor.executor ? <Badge>{actor.executor}</Badge> : null}
      {actor.role === "client" && actor.sessionId ? <Badge>session {actor.sessionId}</Badge> : null}
    </div>
  );
}

export function ActorDetail({ actor }: { actor: LabActor }) {
  return (
    <>
      <ActorBadges actor={actor} />
      <Separator />
      {actor.role === "node" ? <NodeMetadata actor={actor} /> : null}
      {actor.role === "client" ? <ClientMetadata actor={actor} /> : null}
      {actor.role === "inference" ? <InferenceMetadata actor={actor} /> : null}
    </>
  );
}
