'use strict';
// Prepended to bundle.js, so that it runs before any other code of the CLI (upstream #2540): an
// older Node.js gets the upgrade message instead of an error from a dependency the bundle loads.
// It uses no dependency and ES5 syntax only.
(function enforceMinNodeVersion() {
  var REQUIRED_MAJOR = 22;
  var REQUIRED_MINOR = 12;
  var REQUIRED_PATCH = 0;
  var REQUIRED_VERSION = REQUIRED_MAJOR + "." + REQUIRED_MINOR + "." + REQUIRED_PATCH;
  var rawVersion =
    typeof process !== "undefined" &&
    process.versions &&
    typeof process.versions.node === "string"
      ? process.versions.node
      : "";
  // Only the first three numbers are compared, so a pre-release such as 22.12.0-rc.1 counts as
  // 22.12.0.
  var match = /^(\d+)\.(\d+)\.(\d+)/.exec(rawVersion);
  var isSupported = false;
  if (match !== null) {
    var major = Number(match[1]);
    var minor = Number(match[2]);
    var patch = Number(match[3]);
    isSupported =
      major > REQUIRED_MAJOR ||
      (major === REQUIRED_MAJOR &&
        (minor > REQUIRED_MINOR || (minor === REQUIRED_MINOR && patch >= REQUIRED_PATCH)));
  }
  if (!isSupported) {
    var detected = rawVersion ? "v" + rawVersion.replace(/^v/, "") : "unknown";
    process.stderr.write(
      "Error: @sqlanvil/cli requires Node.js " +
        REQUIRED_VERSION +
        " or later (detected " +
        detected +
        ").\nPlease upgrade Node.js to " +
        REQUIRED_VERSION +
        " or later and try again.\n"
    );
    process.exit(1);
  }
})();
