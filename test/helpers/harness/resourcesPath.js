// Electron makes process.resourcesPath read-only, so assigning to it does nothing there.
function setResourcesPath(t, resourcesPath) {
  const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  Object.defineProperty(process, "resourcesPath", { value: resourcesPath, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(process, "resourcesPath", previous);
    else delete process.resourcesPath;
  });
}

module.exports = { setResourcesPath };
