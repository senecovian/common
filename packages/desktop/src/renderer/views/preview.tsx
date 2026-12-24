import { useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { api } from "../api.ts";
import { Button, Empty, IconButton } from "../components/ui.tsx";
import { activeRun, runTool, toggleGame, useStore } from "../store.ts";
import { useCapability } from "./files.tsx";

interface Capture {
  image?: { mimeType: string; data: string };
  viewport?: { width: number; height: number };
}

const NAMES: Record<string, string> = { " ": "Space", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", Control: "Ctrl" };
const BUTTONS = ["left", "middle", "right"] as const;

/** Name of a physical key, so that WASD works on every keyboard layout. */
function keyName(event: KeyboardEvent): string {
  return /^(?:Key|Digit)(.)$/.exec(event.code)?.[1] ?? NAMES[event.key] ?? event.key;
}

/**
 * The running game, as pictures over the bridge. The game keeps its own window, which is where to
 * play at full speed. This view is for watching what the AI does and for quick checks.
 */
export function Preview() {
  const run = useStore(activeRun);
  const connections = useStore((state) => state.connections);
  const visual = useCapability("live_screenshot");
  const input = useCapability("live_input");
  const link = connections.find((connection) => connection.methods.includes("view.capture"));
  const [frame, setFrame] = useState<Capture | null>(null);
  const [problem, setProblem] = useState("");
  const [paused, setPaused] = useState(false);
  const [control, setControl] = useState(false);
  const picture = useRef<HTMLImageElement>(null);

  useEffect(() => {
    if (!link || paused) return;
    let live = true;
    void (async () => {
      while (live) {
        const started = performance.now();
        // One picture at a time, so a slow game is not flooded.
        const failed = await api("bridge.call", { method: "view.capture", params: { maxWidth: Math.min(1280, Math.round((picture.current?.parentElement?.clientWidth ?? 960) * devicePixelRatio)) } }).then(
          (value) => {
            if (live) {
              setFrame(value as Capture);
              setProblem("");
            }
            return false;
          },
          (error: Error) => {
            if (live) setProblem(error.message);
            return true;
          },
        );
        await new Promise((resolve) => setTimeout(resolve, failed || document.hidden ? 1500 : Math.max(20, 100 - (performance.now() - started))));
      }
    })();
    return () => void (live = false);
  }, [link?.id, paused]);

  const send = (event: object) => void api("bridge.call", { method: "input.send", params: { events: [event] } }).catch((error: Error) => setProblem(error.message));

  useEffect(() => {
    if (!control || !link) return;
    const held = new Set<string>();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && event.shiftKey) return setControl(false);
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      const key = keyName(event);
      const pressed = event.type === "keydown";
      if (pressed) held.add(key);
      else held.delete(key);
      send({ type: "key", key, pressed });
    };
    addEventListener("keydown", onKey, true);
    addEventListener("keyup", onKey, true);
    return () => {
      removeEventListener("keydown", onKey, true);
      removeEventListener("keyup", onKey, true);
      // No key may stay down in the game.
      for (const key of held) send({ type: "key", key, pressed: false });
    };
  }, [control, link?.id]);

  /** Position in the game's own pixels. */
  const position = (event: MouseEvent) => {
    const box = picture.current!.getBoundingClientRect();
    const size = frame?.viewport ?? { width: picture.current!.naturalWidth, height: picture.current!.naturalHeight };
    return { x: Math.round(((event.clientX - box.left) / box.width) * size.width), y: Math.round(((event.clientY - box.top) / box.height) * size.height) };
  };
  const lastMove = useRef(0);
  const pointer = control
    ? {
        onMouseDown: (event: MouseEvent) => (event.preventDefault(), send({ type: "mouse_button", button: BUTTONS[event.button] ?? "left", pressed: true, ...position(event) })),
        onMouseUp: (event: MouseEvent) => send({ type: "mouse_button", button: BUTTONS[event.button] ?? "left", pressed: false, ...position(event) }),
        onMouseMove: (event: MouseEvent) => {
          if (event.timeStamp - lastMove.current < 33) return;
          lastMove.current = event.timeStamp;
          send({ type: "mouse_move", ...position(event) });
        },
        onContextMenu: (event: MouseEvent) => event.preventDefault(),
      }
    : {};
  /** For engines that take pictures with their own tools. */
  const take = async () => {
    const outcome = await runTool("engine_live_screenshot", { maxWidth: 1280 });
    const image = outcome?.content?.find((part) => part.type === "image");
    if (image) setFrame({ image });
  };
  const direct = visual.supported && visual.via !== "bridge";
  const save = async () => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
    const outcome = await runTool("image_save", { name: `capture-${stamp}` });
    if (outcome?.ok) useStore.getState().notify("info", outcome.summary ?? "Saved");
  };
  return (
    <div className="stack fill">
      <div className="tool-bar">
        <Button kind={run ? "normal" : "primary"} onClick={() => void toggleGame()}>{run ? "Stop" : "Run"}</Button>
        {direct ? <Button onClick={() => void take()}>Take a picture</Button> : <Button disabled={!link} onClick={() => setPaused(!paused)}>{paused ? "Resume view" : "Pause view"}</Button>}
        <label className="check" title={input.supported ? "Shift+Escape gives the keyboard back" : input.note}>
          <input type="checkbox" disabled={!link || !input.supported} checked={control && Boolean(link)} onChange={(event) => { setControl(event.target.checked); event.target.blur(); }} />
          Send mouse and keyboard to the game
        </label>
        <span className="spacer" />
        {control && link ? <small className="muted">Shift+Escape ends it</small> : null}
        <IconButton icon="camera" label="Save a picture to compare later" disabled={!link && !direct} onClick={() => void save()} />
      </div>
      {problem ? <div className="note warn" role="status">{problem}</div> : null}
      <div className={control ? "image-view control" : "image-view"}>
        {(link || direct) && frame?.image ? (
          <img ref={picture} draggable={false} alt="Running game" src={`data:${frame.image.mimeType};base64,${frame.image.data}`} {...pointer} />
        ) : (
          <Empty>{!visual.supported ? `This engine integration cannot show the game here. ${visual.note ?? ""} The game runs in its own window.` : direct ? "Take a picture to see the game here." : run ? "Waiting for the game to connect." : "Run the game to see it here."}</Empty>
        )}
      </div>
    </div>
  );
}
