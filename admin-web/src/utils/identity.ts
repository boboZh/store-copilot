import { watchIdentity } from './session-sync'

export const identity = watchIdentity(window, import.meta.env.BASE_URL)
