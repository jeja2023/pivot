module.exports = [{
    id: '202612130002_model_capability_evidence',
    description: 'Persist versioned model capability probe results.',
    async upPg(client) {
        await client.query("ALTER TABLE models ADD COLUMN IF NOT EXISTS capability_evidence JSONB NOT NULL DEFAULT '{}'::jsonb");
    }
}];
