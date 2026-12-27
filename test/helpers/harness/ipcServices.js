// setupHandlers starts these services even in tests of unrelated IPCs.
// Stop their timers and close meta-activation.db before removing userData.
function disposeIpcServices(target) {
  target?.metaActivation?.dispose();
  target?.productEvents?.dispose();
}

module.exports = { disposeIpcServices };
