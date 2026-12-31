// Used by both editions and unit-tested without an SDK or generated project.
export function editionManifest(xml, large = false) {
  xml = xml
    .replace(/\s?<uses-feature\b[^>]*android:name="(?:android\.software\.leanback|android\.hardware\.touchscreen)"[^>]*\/>/g, '')
    .replace(/\s?<category\s+android:name="android\.intent\.category\.LEANBACK_LAUNCHER"\s*\/>/g, '')
    .replace(/\s?<uses-permission\b(?=[^>]*android:name="android.permission.SYSTEM_ALERT_WINDOW")(?=[^>]*tools:node="remove")[^>]*\/>/g, '')
  if (!/<uses-permission\b[^>]*android:name="android\.permission\.RECORD_AUDIO"/.test(xml)) {
    xml = xml.replace(/\s?<application/, '\n<uses-permission android:name="android.permission.RECORD_AUDIO" />\n<application')
  }
  if (!/<uses-feature\b[^>]*android:name="android\.hardware\.microphone"/.test(xml)) {
    xml = xml.replace(/\s?<application/, '\n<uses-feature android:name="android.hardware.microphone" android:required="false" />\n<application')
  }
  // Sync-config QR scanning uses the main WebView camera; only the phone/tablet
  // edition shows the scan entry. Car and large-screen builds keep no camera.
  if (!large) {
    if (!/<uses-permission\b[^>]*android:name="android\.permission\.CAMERA"/.test(xml)) {
      xml = xml.replace(/\s?<application/, '\n<uses-permission android:name="android.permission.CAMERA" />\n<application')
    }
    if (!/<uses-feature\b[^>]*android:name="android\.hardware\.camera"/.test(xml)) {
      xml = xml.replace(/\s?<application/, '\n<uses-feature android:name="android.hardware.camera" android:required="false" />\n<application')
    }
  }
  if (!large) return xml
  if (!xml.includes('xmlns:tools=')) xml = xml.replace('<manifest ', '<manifest xmlns:tools="http://schemas.android.com/tools" ')
  xml = xml.replace(
    /\s?<application/,
    '\n<uses-feature android:name="android.software.leanback" android:required="false" />\n<uses-feature android:name="android.hardware.touchscreen" android:required="false" />\n<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW" tools:node="remove" />\n<application'
  )
  xml = xml.replace(/<application\b[^>]*>/, tag => tag.replace(/\sandroid:banner="[^"]*"/g, '').replace('<application', '<application android:banner="@drawable/tv_banner"'))
  xml = xml.replace(/<activity\b[^>]*>/g, tag => (/android:name="[^"]*MainActivity"/.test(tag) ? tag.replace(/\sandroid:screenOrientation="[^"]*"/g, '').replace('<activity', '<activity android:screenOrientation="sensorLandscape"') : tag))
  xml = xml.replace(/(<category\s+android:name="android\.intent\.category\.LAUNCHER"\s*\/>)/, '$1\n<category android:name="android.intent.category.LEANBACK_LAUNCHER" />')
  if (!xml.includes('android:name=".CarPlayerActivity"')) {
    // Keep the existing launcher component and move WebView creation behind it.
    const main = xml.match(/<activity\b[^>]*android:name="[^"]*MainActivity"[^>]*>/)?.[0]
    if (!main) throw new Error('Missing Android MainActivity')
    const player = main
      .replace(/android:name="[^"]*MainActivity"/, 'android:name=".CarPlayerActivity"')
      .replace(/\sandroid:exported="[^"]*"/, '')
      .replace(/>$/, ' android:exported="false" />')
    xml = xml.replace('</application>', `    ${player}\n    </application>`)
  }
  // Let the player receive night-mode configuration updates without recreating the WebView.
  return xml.replace(/<activity\b[^>]*android:name="\.CarPlayerActivity"[^>]*>/, tag => {
    const existing = tag.match(/android:configChanges="([^"]*)"/)
    const changes = new Set([...(existing ? existing[1].split('|') : []), 'uiMode'])
    const attribute = `android:configChanges="${[...changes].join('|')}"`
    return existing ? tag.replace(existing[0], attribute) : tag.replace('<activity', `<activity ${attribute}`)
  })
}

export function withPluginRenderer(xml) {
  const service = '<service android:name="app.bilimusic.plugins.PluginSurfaceService"\n' + '            android:process=":plugin_renderer" android:exported="false" />'
  const previous = /<service\b(?=[^>]*android:name="app\.bilimusic\.plugins\.PluginSurfaceService")[^>]*\/>/
  return previous.test(xml) ? xml.replace(previous, service) : xml.replace('</application>', `    ${service}\n    </application>`)
}
