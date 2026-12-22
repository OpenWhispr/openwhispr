# Desktop voice control

Enable screen context in the Voice Assistant settings to share screenshots and accessibility labels. Workspace policy and operating system permissions also apply. Ordinary on-demand screenshots follow the pointer display. A screenshot taken when the hotkey is pressed follows the target window.

- **Assist** leaves desktop interaction tools off.
- **Guide** highlights controls.
- **Preview** shows proposed actions without sending input.
- **Control** sends input to the active desktop. Say “Stop” or press Escape twice to interrupt. Confirm sensitive actions in the approval card.
- **Background** can target a specific running application. If the app disappears or the helper cannot safely insert text at the selection, the action stops.

The chat model plans a batch of steps. The desktop runner checks the targets, applies deterministic risk rules, and returns observations to the chat model for follow-up. There is no separate risk-model request. A confirmation authorizes one action. If a routine has more steps after that action, the assistant reports an incomplete run. Check the application before requesting the remaining steps.

## Screen data and live calls

A separately selected vision model receives screenshots and crops for ordinary chat. The chat model can receive control labels and the vision answer. Tool receipts omit desktop arguments and observed content. The assistant's final answer can still include text read from the screen. Saved routines are local and are removed during a managed data wipe.

Gemini Live is an explicit choice for an individual call. Select Gemini as the Voice Assistant provider. Live requires a Gemini key, screen sharing, and permission to use Gemini for both speech and reasoning. A separate vision model disables this choice. Live sends microphone audio, masked images and control labels to Gemini. A connection failure can fall back to an ordinary call. Turning off sharing ends the live session.

## Platform limits

The native helpers support macOS, Windows and Linux with X11. Native Wayland desktop control is unsupported. On macOS, Accessibility can supply controls without Screen Recording permission. Images require Screen Recording permission. Background insertion depends on the accessibility features of the target application.
