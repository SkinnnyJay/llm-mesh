import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useLabStore } from "@/lib/store";
import type { LabActor, Topology } from "@/lib/types";

interface Reply {
  actorId: string;
  text: string;
}

export interface ChatDraft {
  message: string;
  setMessage: (message: string) => void;
  lastReply: Reply | null;
  setLastReply: (reply: Reply | null) => void;
}

export function ActorChat({ actor, draft }: { actor: LabActor; draft: ChatDraft }) {
  const setTopology = useLabStore((s) => s.setTopology);
  const [busy, setBusy] = useState(false);
  const { message, setMessage, lastReply, setLastReply } = draft;
  const reply = lastReply !== null && lastReply.actorId === actor.id ? lastReply.text : null;

  if (actor.role !== "client") {
    return <p className="text-sm text-slate-400">Select a client to compose and send a message.</p>;
  }

  const send = async (): Promise<void> => {
    setBusy(true);
    try {
      const data = await api<{ reply: string; actor?: LabActor; topology: Topology }>(
        `/api/clients/${actor.id}/chat`,
        { method: "POST", body: JSON.stringify({ message }) },
      );
      setLastReply({ actorId: actor.id, text: data.reply });
      setTopology(data.topology);
    } catch (e) {
      setLastReply({ actorId: actor.id, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Textarea
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        placeholder="Message…"
      />
      <Button disabled={busy || !message.trim()} onClick={() => void send()}>
        Send
      </Button>
      {reply ? (
        <pre className="whitespace-pre-wrap rounded-md border border-slate-800 bg-slate-900 p-3 text-xs text-slate-200">
          {reply}
        </pre>
      ) : null}
    </>
  );
}
