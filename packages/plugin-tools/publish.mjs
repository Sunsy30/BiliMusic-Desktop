import {buildProject, testProject, validateProject} from './project.mjs'
import {publishArtifact} from './dist/publish.js'

export {mergeRelease} from './dist/submission.js'
export {publishArtifact}

export async function publishProject(directory, options = {}, dependencies = {}) {
  await validateProject(directory)
  testProject(directory)
  const built = await buildProject(directory, {write: false})
  const repeated = await buildProject(directory, {write: false})
  if (built.sha256 !== repeated.sha256 || !built.bytes.equals(repeated.bytes)) throw new Error('Local plugin builds are not reproducible')
  return publishArtifact({directory, manifest: built.manifest, bytes: built.bytes, sha256: built.sha256, options, dependencies})
}
