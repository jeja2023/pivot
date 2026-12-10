'use strict';

const { installDesktopVoiceRecognition } = require('./voice-recognition');
const { installDesktopVoiceSynthesis } = require('./voice-synthesis');

function installDesktopVoice(options) {
    const recognition = installDesktopVoiceRecognition(options);
    const synthesis = installDesktopVoiceSynthesis(options);
    return { stop() { recognition.stop(); synthesis.stop(); } };
}

module.exports = { installDesktopVoice };
