import { api, type User } from '../api/http'

export const accounts = {
  current: () => api<User>('me'),
  register: (login: string, password: string) => api('register', { login, password }),
  login: (login: string, password: string) => api('login', { login, password }),
}
