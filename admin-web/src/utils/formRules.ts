import type { FormItemRule } from 'element-plus'

export const ruleRequired = (message: string): FormItemRule => ({ required: true, message, trigger: 'blur' })
export const ruleMaxLength = (max: number): FormItemRule => ({
	max,
	message: `不能超过 ${max} 个字符`,
	trigger: 'blur',
})
