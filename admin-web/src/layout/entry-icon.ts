import { Grid, OfficeBuilding, PriceTag, Switch, User, Key } from '@element-plus/icons-vue'

const icons = {
	'/home': Grid,
	'/org': OfficeBuilding,
	'/member': User,
	'/roles': Key,
	'/member/handover': Switch,
	'/tag-dict': PriceTag,
}

export function entryIcon(path: string) {
	return icons[path as keyof typeof icons] ?? Grid
}
