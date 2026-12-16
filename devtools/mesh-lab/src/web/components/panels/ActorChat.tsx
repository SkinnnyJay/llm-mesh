import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { postJson } from "@/lib/api";
import { useLabStore } from "@/lib/store";
import type { LabActor, Topology } from "@/lib/types";
import type { BusyState } from "./ActorActions.js";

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

interface ActorChatProps extends BusyState {
  actor: LabActor;
  draft: ChatDraft;
}

export function ActorChat({ actor, draft, busy, setBusy }: ActorChatProps) {
  const setTopology = useLabStore((s) => s.setTopology);
  const { message, setMessage, lastReply, setLastReply } = draft;
  const reply = lastReply !== null && lastReply.actorId === actor.id ? lastReply.text : null;

  if (actor.role !== "client") {
    return <p className="text-sm text-slate-400">Select a client to compose and send a message.</p>;
  }

  const send = async (): Promise<void> => {
    setBusy(true);
    try {
      const data = await postJson<{ reply: string; actor?: LabActor; topology: Topology }>(
        `/api/clients/${actor.id}/chat`,
        JSON.stringify({ message }),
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
