import React, { useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { Eye, EyeOff, Loader2, ShieldCheck, Lock, AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CardFooter,
} from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { useAuth } from '@/context/AuthContext'
import { toast } from 'sonner'

const loginSchema = z.object({
  email: z.string().email('Informe um e-mail válido no formato nome@exemplo.com'),
  password: z.string().min(6, 'A senha deve ter no mínimo 6 caracteres'),
})

type LoginFormValues = z.infer<typeof loginSchema>

export default function LoginPage() {
  const { login } = useAuth()
  const [showPassword, setShowPassword] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const form = useForm<LoginFormValues>({
    resolver: zodResolver(loginSchema),
    mode: 'onTouched',
    defaultValues: {
      email: 'andrebruniera@gmail.com',
      password: '',
    },
  })

  const { isSubmitting } = form.formState

  async function onSubmit(values: LoginFormValues) {
    setErrorMsg(null)
    const res = await login(values.email, values.password)
    if (!res.success) {
      const msg = res.error || 'Credenciais inválidas. Verifique seu e-mail e senha.'
      setErrorMsg(msg)
      toast.error(msg)
    } else {
      toast.success('Acesso administrativo autenticado com sucesso!')
    }
  }

  return (
    <div className="min-h-dvh flex items-center justify-center p-4 bg-[#0a0a0c] bg-radial from-[#18181f] to-[#0a0a0c]">
      <div className="w-full max-w-md">
        {/* Brand Header */}
        <div className="text-center mb-6">
          <div className="inline-flex items-center justify-center h-14 w-14 rounded-2xl bg-orange-600/10 border border-orange-500/30 text-orange-500 mb-3 shadow-[0_0_20px_rgba(249,115,22,0.15)]">
            <Lock className="h-7 w-7" aria-hidden="true" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white flex items-center justify-center gap-2">
            MHMIXX <span className="text-orange-500">CONNECT</span>
          </h1>
          <p className="text-sm text-zinc-400 mt-1">
            Painel Administrativo de Integração Bancária Santander
          </p>
          <div className="flex justify-center items-center gap-2 mt-2">
            <Badge
              variant="outline"
              className="border-orange-500/30 text-orange-400 bg-orange-950/20 text-xs"
            >
              Versão 0.0.1
            </Badge>
            <Badge
              variant="outline"
              className="border-zinc-800 text-zinc-400 bg-zinc-900/40 text-xs"
            >
              Ambiente Sandbox Ativo
            </Badge>
          </div>
        </div>

        <Card className="border-zinc-800 bg-[#121217] shadow-2xl">
          <CardHeader className="space-y-1 pb-4">
            <CardTitle className="text-lg font-semibold text-white">Login Administrativo</CardTitle>
            <CardDescription className="text-zinc-400 text-xs">
              Entre com as credenciais de administrador interno da MHMIXX.
            </CardDescription>
          </CardHeader>

          <CardContent>
            {errorMsg && (
              <div
                role="alert"
                className="mb-4 p-3 rounded-md bg-red-950/40 border border-red-800/60 text-red-200 text-xs flex items-start gap-2.5"
              >
                <AlertTriangle
                  className="h-4 w-4 text-red-400 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <span>{errorMsg}</span>
              </div>
            )}

            <Form {...form}>
              <form
                noValidate
                onSubmit={(e) =>
                  isSubmitting ? e.preventDefault() : form.handleSubmit(onSubmit)(e)
                }
                className="space-y-4"
              >
                <FormField
                  control={form.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-zinc-300 text-xs">
                        E-mail de Acesso{' '}
                        <span className="text-orange-500" aria-hidden="true">
                          *
                        </span>
                      </FormLabel>
                      <FormControl>
                        <Input
                          type="email"
                          autoComplete="username"
                          spellCheck={false}
                          placeholder="admin@mhmixx.com.br"
                          className="bg-[#181820] border-zinc-700/80 text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                          required
                          {...field}
                        />
                      </FormControl>
                      <FormMessage className="text-red-400 text-xs" />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-zinc-300 text-xs">
                        Senha{' '}
                        <span className="text-orange-500" aria-hidden="true">
                          *
                        </span>
                      </FormLabel>
                      <div className="relative">
                        <FormControl>
                          <Input
                            type={showPassword ? 'text' : 'password'}
                            autoComplete="current-password"
                            required
                            placeholder="••••••••"
                            className="bg-[#181820] border-zinc-700/80 text-white pr-10 focus-visible:ring-orange-500"
                            {...field}
                          />
                        </FormControl>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="absolute right-0 top-0 h-full text-zinc-400 hover:text-white"
                          aria-label={showPassword ? 'Ocultar senha' : 'Exibir senha'}
                          aria-pressed={showPassword}
                          onClick={() => setShowPassword((v) => !v)}
                        >
                          {showPassword ? (
                            <EyeOff className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <Eye className="h-4 w-4" aria-hidden="true" />
                          )}
                        </Button>
                      </div>
                      <FormMessage className="text-red-400 text-xs" />
                    </FormItem>
                  )}
                />

                <Button
                  type="submit"
                  aria-disabled={isSubmitting}
                  className="w-full bg-orange-600 hover:bg-orange-500 text-white font-medium py-2 rounded-md transition-colors shadow-[0_0_15px_rgba(234,88,12,0.3)] mt-2"
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                      Autenticando...
                    </>
                  ) : (
                    'Entrar no Painel'
                  )}
                </Button>
              </form>
            </Form>
          </CardContent>

          <CardFooter className="pt-2 border-t border-zinc-800/80 flex flex-col items-center gap-1.5 text-center">
            <div className="flex items-center gap-1 text-[11px] text-zinc-400">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
              <span>Autenticação administrativa protegida via Skip Cloud</span>
            </div>
            <p className="text-[10px] text-zinc-400">
              Ambiente restrito • Segredos e certificados mTLS protegidos no cofre de backend
            </p>
          </CardFooter>
        </Card>
      </div>
    </div>
  )
}
