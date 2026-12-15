import { api, setSession, type User } from '../api/http'

export const accounts = {
  current: () => api<User>('me'),
  register: (login: string, password: string) => api('register', { login, password }),
  login: async (login: string, password: string) => {
    const { token } = await api<{ token: string }>('login', { login, password })
    setSession(token)
  },
}
