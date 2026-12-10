$ErrorActionPreference = 'Stop'
$engine = $null
$reader = $null
try {
    $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding($false, $true)))
    $request = $reader.ReadToEnd() | ConvertFrom-Json
    if ($request.language -isnot [string] -or $request.language -notmatch '^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$' -or
        $request.text -isnot [string] -or [string]::IsNullOrWhiteSpace($request.text) -or $request.text.Length -gt 1200) { exit 4 }

    Add-Type -AssemblyName System.Speech
    $engine = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $voices = @($engine.GetInstalledVoices() | Where-Object { $_.Enabled })
    $language = $request.language.Split('-')[0]
    $voice = $voices | Where-Object { $_.VoiceInfo.Culture.Name -eq $request.language } | Select-Object -First 1
    if (-not $voice) {
        $voice = $voices | Where-Object { $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $language } | Select-Object -First 1
    }
    if (-not $voice) { exit 2 }
    $engine.SelectVoice($voice.VoiceInfo.Name)
    try {
        $engine.SetOutputToDefaultAudioDevice()
        # 以纯文本朗读，回复中的标记不作为 SSML 处理。
        $engine.Speak([string]$request.text)
    } catch { exit 3 }
    exit 0
} catch { exit 4 }
finally {
    if ($engine) { $engine.Dispose() }
    if ($reader) { $reader.Dispose() }
}
