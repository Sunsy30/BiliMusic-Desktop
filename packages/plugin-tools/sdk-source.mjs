import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const workspace = new URL('../plugin-sdk/sdk.mjs', import.meta.url)
const packed = new URL('./.packed/plugin-sdk/sdk.mjs', import.meta.url)
const sdk = [packed, workspace].find(candidate => existsSync(candidate)) ?? new URL(import.meta.resolve('@bilimusic/plugin-sdk'))
export const sdkRoot = fileURLToPath(new URL('.', sdk))
export const contract = await import(new URL('./contract.mjs', sdk))
export const theme = await import(new URL('./theme.mjs', sdk))
export const permissions = await import(new URL('./permissions.mjs', sdk))
