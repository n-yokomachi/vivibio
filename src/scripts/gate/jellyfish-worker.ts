import type { JellyRequest } from './jellyfish-format';
import { composeFrame } from './jellyfish-sim';

const scope = self as unknown as {
  onmessage: (e: MessageEvent<JellyRequest>) => void;
  postMessage: (message: unknown, transfer: Transferable[]) => void;
};

scope.onmessage = ({ data }) => {
  const frame = composeFrame(data.t, data.light);
  scope.postMessage(frame, [frame.chars.buffer, frame.ink.buffer]);
};
