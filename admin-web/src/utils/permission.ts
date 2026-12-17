export type Permission = string | string[] | undefined

export function hasPermission(required: Permission, granted: readonly string[]): boolean {
	if (!required) return true
	return (Array.isArray(required) ? required : [required]).every(code => granted.includes(code))
}
