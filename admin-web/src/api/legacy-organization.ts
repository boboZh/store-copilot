import { organization, type Status, type Region, type Store } from '@/api/organization'
import request from '@/utils/request'
import type { Profile } from '@/utils/profile'
import { contextHeaders } from '@/utils/tenant'

// 只有旧环境的组织及角色维护页导入此模块。
export function legacyOrganization(profile: Profile) {
	const headers = contextHeaders(profile)
	const { all } = organization(profile)
	return {
		save: (resource: 'regions' | 'stores', data: object, id?: string) =>
			id
				? request.patch('/v1/' + resource + '/' + id, data, { headers })
				: request.post('/v1/' + resource, data, { headers }),
		setStatus: (resource: 'regions' | 'stores', id: string, status: Status) =>
			request.patch('/v1/' + resource + '/' + id + '/status', { status }, { headers }),
		moveStore: (id: string, region_id: string) =>
			request.patch('/v1/stores/' + id + '/region', { region_id }, { headers }),
		removeRegion: (id: string) => request.delete('/v1/regions/' + id, { headers }),
		regions: () => all<Region>('regions'),
		stores: () => all<Store>('stores'),
	}
}
