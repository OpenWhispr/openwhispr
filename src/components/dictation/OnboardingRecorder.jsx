import React from "react";
import App from "../../App.jsx";
import { useOnboardingAssistantDemo } from "../../hooks/useOnboardingAssistantDemo";

// A first-run recorder can outlive the setup window that started it.
function publishOnboardingDemoEvent(event) {
  if (localStorage.getItem("onboardingCompleted") === "true") return;
  window.electronAPI?.publishOnboardingDemoEvent?.(event);
}

function publishAssistantEvent(event) {
  publishOnboardingDemoEvent({ ...event, kind: "assistant" });
}

export default function OnboardingRecorder() {
  const runDemo = useOnboardingAssistantDemo(publishAssistantEvent);
  return <App onDemoEvent={publishOnboardingDemoEvent} onOnboardingAssistantCommand={runDemo} />;
}
