$ErrorActionPreference = 'Stop'
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
if (!(Test-Path -LiteralPath "$framework\csc.exe")) {
    $framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319'
}
& "$framework\csc.exe" /nologo /optimize+ /codepage:65001 /target:exe "/out:$PSScriptRoot\bridge.exe" "/reference:$framework\WPF\UIAutomationClient.dll" "/reference:$framework\WPF\UIAutomationTypes.dll" "/reference:$framework\WPF\WindowsBase.dll" /reference:System.Windows.Forms.dll /reference:System.Xml.Linq.dll "$PSScriptRoot\Bridge.cs" "$PSScriptRoot\ModelMenu.cs"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
