// Minimal Node-RED settings for the sensor simulator.
module.exports = {
    flowFile: 'flows.json',
    credentialSecret: false,
    uiPort: process.env.PORT || 1880,
    logging: {
        console: { level: 'info', metrics: false, audit: false },
    },
    exportGlobalContextKeys: false,
    functionGlobalContext: {},
    editorTheme: {
        projects: { enabled: false },
    },
};
