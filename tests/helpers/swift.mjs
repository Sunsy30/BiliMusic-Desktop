import childProcess from 'node:child_process'
import {join} from 'node:path'

export function runSwiftFixture(folder, sources, flags = []) {
  const executable = join(folder, 'cases')
  // Let xcrun select the host SDK and compiler together from DEVELOPER_DIR or xcode-select.
  childProcess.execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', '-module-cache-path', join(folder, 'module-cache'), ...flags, ...sources, join(folder, 'main.swift'), '-o', executable], {timeout: 60000})
  return childProcess.execFileSync(executable, {encoding: 'utf8'})
}
