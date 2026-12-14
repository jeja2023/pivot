const { getAppSettingValue, saveAppSettings } = require('./app-settings');

const PUBLIC_REGISTRATION_SETTING_KEY = 'allow_public_registration';

function parseBooleanSetting(value) {
    return String(value || '').trim().toLowerCase() === 'true';
}

function getPublicRegistrationSetting() {
    const value = getAppSettingValue(PUBLIC_REGISTRATION_SETTING_KEY);
    if (value !== undefined) return parseBooleanSetting(value);
    return process.env.ALLOW_PUBLIC_REGISTRATION === 'true';
}

async function setPublicRegistrationSetting(enabled, updatedBy, audit) {
    const value = enabled ? 'true' : 'false';
    await saveAppSettings([{ key: PUBLIC_REGISTRATION_SETTING_KEY, value, fallback: process.env.ALLOW_PUBLIC_REGISTRATION === 'true' }], updatedBy, audit);
    return enabled;
}

module.exports = {
    PUBLIC_REGISTRATION_SETTING_KEY,
    getPublicRegistrationSetting,
    setPublicRegistrationSetting
};
