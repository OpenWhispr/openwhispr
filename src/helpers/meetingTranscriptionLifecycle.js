function createMeetingTranscriptionLifecycle({
  start,
  stop,
  onOwnerLost = () => {},
  onError = () => {},
}) {
  let operationTail = Promise.resolve();
  const sessions = new Map();

  const enqueue = (operation) => {
    const pending = operationTail.then(operation, operation);
    operationTail = pending.then(
      () => undefined,
      () => undefined
    );
    return pending;
  };

  const detachOwnerListeners = (session) => {
    if (!session.ownerLossHandler) return;

    session.ownerWebContents?.removeListener?.("destroyed", session.ownerLossHandler);
    session.ownerWebContents?.removeListener?.("render-process-gone", session.ownerLossHandler);
    session.ownerWebContents?.removeListener?.(
      "did-start-navigation",
      session.ownerNavigationHandler
    );
    session.ownerLossHandler = null;
    session.ownerNavigationHandler = null;
  };

  const removeSession = (session) => {
    detachOwnerListeners(session);
    if (sessions.get(session.sessionId) === session) {
      sessions.delete(session.sessionId);
    }
  };

  const resolveSession = (expectedSessionId) => {
    if (expectedSessionId != null) return sessions.get(expectedSessionId) ?? null;
    return sessions.values().next().value ?? null;
  };

  // The first stop's reason is the one that ended the session.
  const stopSession = (expectedSessionId, reason) => {
    const session = resolveSession(expectedSessionId);
    if (!session) {
      return Promise.resolve({ success: false, reason: "stale-session" });
    }
    // A user's stop may be draining a dropped track when its renderer goes away.
    // Revoke that reconnect immediately while retaining the initial stop reason.
    if (reason === "window-lost") onOwnerLost(session.sessionId);
    if (session.stopPromise) return session.stopPromise;

    session.stopRequested = true;
    session.startController.abort();
    session.state = "stopping";
    session.stopPromise = enqueue(async () => {
      try {
        if (!session.startSucceeded) return { success: true };
        return await stop(session.sessionId, reason);
      } finally {
        removeSession(session);
      }
    });
    return session.stopPromise;
  };

  // `onQueued` runs once the session is registered, from when a stop can find it.
  const startSession = ({ sessionId, ownerWebContents, options, onQueued }) => {
    // A renderer that reloads mid-recording forgets its session while this side
    // keeps capturing. The same owner asking to start again can only mean that,
    // so retire its stale sessions instead of refusing every start until restart.
    for (const session of sessions.values()) {
      if (
        ownerWebContents &&
        session.ownerWebContents === ownerWebContents &&
        session.state !== "stopping"
      ) {
        void stopSession(session.sessionId, "window-lost").catch((error) =>
          onError(error, session.sessionId)
        );
      }
    }
    const operationInProgress = [...sessions.values()].some(
      (session) => session.state !== "stopping"
    );
    if (operationInProgress || sessions.has(sessionId)) {
      return Promise.resolve({ success: false, error: "Operation in progress" });
    }

    const session = {
      sessionId,
      ownerWebContents,
      state: "queued",
      startController: new AbortController(),
      startSucceeded: false,
      stopRequested: false,
      stopPromise: null,
      ownerLossHandler: null,
      ownerNavigationHandler: null,
    };
    sessions.set(sessionId, session);

    const startPromise = enqueue(async () => {
      if (session.stopRequested) {
        removeSession(session);
        return { success: false, error: "Start canceled", reason: "canceled", sessionId };
      }

      session.state = "starting";
      try {
        const result = await start({
          sessionId,
          ownerWebContents,
          options,
          signal: session.startController.signal,
        });
        session.startSucceeded = result?.success === true;
        if (!session.startSucceeded) {
          removeSession(session);
        } else if (!session.stopRequested) {
          session.state = "active";
        }
        return result;
      } catch (error) {
        removeSession(session);
        throw error;
      }
    });

    const handleOwnerLoss = () => {
      void stopSession(sessionId, "window-lost").catch((error) => {
        onError(error, sessionId);
      });
    };
    // A main-frame navigation (reload, onboarding restart) replaces the renderer
    // that owns the session, so it counts as owner loss too.
    const handleOwnerNavigation = (details) => {
      if (!details?.isMainFrame || details?.isSameDocument) return;
      handleOwnerLoss();
    };
    session.ownerLossHandler = handleOwnerLoss;
    session.ownerNavigationHandler = handleOwnerNavigation;
    ownerWebContents?.once?.("destroyed", handleOwnerLoss);
    ownerWebContents?.once?.("render-process-gone", handleOwnerLoss);
    ownerWebContents?.on?.("did-start-navigation", handleOwnerNavigation);

    if (ownerWebContents?.isDestroyed?.()) {
      handleOwnerLoss();
    }
    onQueued?.();

    return startPromise;
  };

  // Quitting ends a start still connecting (or retrying), so it can't go live
  // after the quit has closed out the audit log.
  const stopStartingSessions = (reason) =>
    Promise.allSettled(
      [...sessions.values()]
        .filter((session) => session.state === "queued" || session.state === "starting")
        .map((session) => stopSession(session.sessionId, reason))
    );

  return {
    owns: (sender) =>
      !!sender &&
      [...sessions.values()].some(
        (session) =>
          session.ownerWebContents === sender &&
          (session.state === "active" || session.state === "starting")
      ),
    startSession,
    stopSession,
    stopStartingSessions,
    runModelFileOperation: enqueue,
  };
}

module.exports = createMeetingTranscriptionLifecycle;
