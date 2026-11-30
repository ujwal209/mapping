import { createContext, useContext } from 'react'
import type { ProjectItem } from '@/lib/api/projectsApi'

export const ActiveProjectContext = createContext<ProjectItem | undefined>(undefined)

export function useActiveProject() {
  return useContext(ActiveProjectContext)
}
