// Zen Agent Bridge (Route B - AutoConfig bootstrap)
// First line MUST be a comment per Mozilla AutoConfig spec.

try {
  const { Services } = globalThis;
  const { Cc, Ci, ChromeUtils } = globalThis;

  function logBridge(msg) {
    try {
      Services.console.logStringMessage("[ZenAgentBridge] " + msg);
    } catch (_) {}
  }

  function bootstrapZenAgentBridge() {
    if (globalThis.__zenAgentBridgeBooted) return;
    globalThis.__zenAgentBridgeBooted = true;

    try {
      const appDir = Services.dirsvc.get("GreD", Ci.nsIFile);
      const agentDir = appDir.clone();
      agentDir.append("zen-agent");
      if (!agentDir.exists() || !agentDir.isDirectory()) {
        logBridge("zen-agent directory not found: " + agentDir.path);
        return;
      }

      const resProto = Services.io
        .getProtocolHandler("resource")
        .QueryInterface(Ci.nsIResProtocolHandler);
      const agentUri = Services.io.newFileURI(agentDir);
      resProto.setSubstitution("zen-agent", agentUri);

      const { ActorManagerParent } = ChromeUtils.importESModule(
        "resource://gre/modules/ActorManagerParent.sys.mjs"
      );

      const actorDef = {
        ZenAgent: {
          parent: {
            esModuleURI: "resource://zen-agent/ZenAgentParent.sys.mjs",
          },
          child: {
            esModuleURI: "resource://zen-agent/ZenAgentChild.sys.mjs",
          },
          allFrames: true,
          includeChrome: false,
          safeForUntrustedWebProcess: true,
        },
      };

      try {
        ActorManagerParent.addJSWindowActors(actorDef);
      } catch (actorErr) {
        delete actorDef.ZenAgent.safeForUntrustedWebProcess;
        ActorManagerParent.addJSWindowActors(actorDef);
      }

      const { ZenAgentServer } = ChromeUtils.importESModule(
        "resource://zen-agent/ZenAgentServer.sys.mjs"
      );
      ZenAgentServer.start();
      logBridge("Bootstrapped successfully from " + agentDir.path);
    } catch (err) {
      logBridge("Bootstrap error: " + err + "\n" + (err?.stack || ""));
    }
  }

  const startupObserver = {
    observe(subject, topic) {
      if (topic === "final-ui-startup") {
        try {
          Services.obs.removeObserver(startupObserver, "final-ui-startup");
        } catch (_) {}
        bootstrapZenAgentBridge();
      }
    },
  };
  Services.obs.addObserver(startupObserver, "final-ui-startup");
} catch (outerErr) {
  try {
    Components.utils.reportError("[ZenAgentBridge] outer error: " + outerErr);
  } catch (_) {}
}
