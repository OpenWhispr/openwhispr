const { withPodfile } = require('expo/config-plugins');

module.exports = function withGigaamRuntime(config) {
  return withPodfile(config, (cfg) => {
    const pod = "  pod 'SherpaOnnxC', :podspec => '../plugins/gigaam-runtime/SherpaOnnxC.podspec'";
    const contents = cfg.modResults.contents;
    if (contents.includes(pod)) return cfg;

    const appTarget = /^target ['"][^'"]+['"] do\s*$/m;
    if (!appTarget.test(contents)) {
      throw new Error('Could not find the iOS app target for the GigaAM runtime.');
    }
    cfg.modResults.contents = contents.replace(appTarget, (line) => `${line}\n${pod}\n`);
    return cfg;
  });
};
