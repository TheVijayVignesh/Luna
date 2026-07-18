/**
 * SpeechBubble — the on-screen view for SpeechBubbleController.
 *
 * A small, semi-transparent, rounded pill that fades in
 * whenever the avatar speaks and fades out a moment after
 * the speech ends. The bubble must never dominate the
 * screen — it's a hint, not a chat window.
 *
 * Visual rules:
 *   - Auto-sizes to its content; max 2 lines, then ellipsises.
 *   - max-width is 60% of the panel so it never touches the
 *     avatar or the panel edge.
 *   - Renders in the top-left of the panel; the avatar is
 *     centred. CSS can move it later.
 *   - Pointer-events: none — never intercept clicks.
 */

import { useEffect, useState } from "react";
import type { SpeechBubbleController, SpeechBubbleState } from "../controllers/SpeechBubbleController";

export function SpeechBubble({
  controller,
}: {
  controller: SpeechBubbleController;
}): JSX.Element {
  const [state, setState] = useState<SpeechBubbleState>(controller.getState());
  useEffect(() => controller.subscribe(setState), [controller]);

  return (
    <div
      className="speech-bubble"
      style={{
        opacity: state.opacityTarget,
        // A tiny bit of transform so the fade looks alive
        // instead of just dimming.
        transform: `translateY(${(1 - state.opacityTarget) * 4}px)`,
      }}
      aria-hidden={!state.visible}
    >
      {state.text}
    </div>
  );
}
