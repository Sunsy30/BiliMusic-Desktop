import {existsSync} from 'node:fs'
import {chromium} from 'playwright'

export function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(Boolean)
  try {
    candidates.push(chromium.executablePath())
  } catch {
    // Playwright may not know its bundled executable path in every install.
  }
  return candidates.find(candidate => existsSync(candidate))
}
