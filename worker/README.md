# Gateway mTLS do Santander Sandbox (Cloudflare Worker)

Este Worker é um **gateway** que recebe uma requisição autenticada, faz a autenticação OAuth 2.0 (`client_credentials`) no Santander Sandbox **usando o seu certificado de cliente (mTLS)** e devolve apenas o status e a validade do token.

- Você faz o deploy **na sua máquina Windows**, com a sua conta Cloudflare (plano gratuito). Nada disso é implantado pelo projeto.
- O Worker **não** expõe proxy genérico: existe só a rota `POST /auth/token`. Qualquer outra rota responde `404`.
- O destino do Santander é fixo no código: `https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token`.
- O token de acesso fica só na memória do Worker e **nunca** é devolvido ou registrado.

> **Regra de ouro:** o arquivo `key.pem` é a **chave privada** do seu certificado. Ele nunca deve ser enviado para o GitHub, colado em chats ou guardado dentro da pasta do projeto.

---

## Passo 0 — Pré-requisitos

Você precisa de:

1. Seu certificado do Santander no formato **PFX/P12** (`certificado.pfx`) e a **senha** dele.
2. **Client ID** e **Client Secret** da aplicação no portal do Santander Sandbox.
3. Uma conta gratuita na **Cloudflare** (https://dash.cloudflare.com/sign-up).
4. Uma pasta de trabalho **fora** do repositório, por exemplo `C:\Certificados-Santander\`. Coloque ali o `.pfx` e, depois, os `.pem`.

---

## Passo 1 — Instalar Node.js LTS e o Wrangler

1. Baixe o **Node.js LTS** em https://nodejs.org e instale com as opções padrão.
2. Abra o **PowerShell** e confira:

```powershell
node -v
npm -v
```

3. Instale o Wrangler (CLI da Cloudflare):

```powershell
npm install -g wrangler
wrangler --version
```

4. Faça login na sua conta Cloudflare. O comando abre o navegador para você autorizar:

```powershell
wrangler login
```

---

## Passo 2 — Converter o PFX em PEM com OpenSSL

O Wrangler precisa do certificado (`cert.pem`) e da chave privada (`key.pem`) separados.

### 2.1 Onde está o OpenSSL

- **Git for Windows** já inclui o OpenSSL. Se você tem o Git instalado, ele fica em:
  `C:\Program Files\Git\usr\bin\openssl.exe`
- Se não tiver: baixe o **Git for Windows** em https://git-scm.com/download/win (é a forma mais simples), ou o OpenSSL para Windows em https://slproweb.com/products/Win32OpenSSL.html.

Para usar o OpenSSL sem digitar o caminho completo, abra o PowerShell **dentro da pasta de trabalho** e rode (ajuste o caminho se for diferente):

```powershell
cd C:\Certificados-Santander
$openssl = "C:\Program Files\Git\usr\bin\openssl.exe"
& $openssl version
```

### 2.2 Gerar o certificado (`cert.pem`), incluindo a cadeia intermediária

Este comando gera o certificado do cliente **e** os certificados intermediários que estiverem no PFX (a cadeia). A senha do PFX é pedida de forma interativa — ela não fica no histórico do terminal.

```powershell
& $openssl pkcs12 -in certificado.pfx -nokeys -out cert.pem
```

Se o OpenSSL reclamar de algoritmo antigo (`unsupported` / `RC2`), repita com a opção `-legacy`:

```powershell
& $openssl pkcs12 -in certificado.pfx -nokeys -legacy -out cert.pem
```

> Por que sem `-clcerts`: usar `-clcerts` gera só o certificado folha e pode deixar a cadeia de fora. Sem essa opção, o `cert.pem` traz tudo o que o PFX contém, exceto a chave.

### 2.3 Gerar a chave privada (`key.pem`)

```powershell
& $openssl pkcs12 -in certificado.pfx -nocerts -nodes -out key.pem
```

- `-nocerts` deixa de fora os certificados, gerando só a chave.
- `-nodes` grava a chave **sem senha** (necessário para o upload). O arquivo fica sem proteção extra, por isso a pasta de trabalho deve ser privada e os arquivos devem ser apagados ao final (Passo 7).
- Se o OpenSSL mostrar um aviso de que `-nodes` é obsoleto, use `-noenc` no lugar. O resultado é o mesmo.

### 2.4 Conferir os arquivos

```powershell
Get-Content .\cert.pem -TotalCount 1      # deve começar com -----BEGIN CERTIFICATE-----
Get-Content .\key.pem -TotalCount 1      # deve começar com -----BEGIN PRIVATE KEY----- (ou RSA PRIVATE KEY)
```

Não abra os arquivos no Bloco de Notas para "olhar" o conteúdo: eles contêm dados sensíveis.

---

## Passo 3 — Enviar o certificado para a Cloudflare (mTLS)

Ainda na pasta `C:\Certificados-Santander`:

```powershell
npx wrangler mtls-certificate upload --cert cert.pem --key key.pem --name santander-client
```

A saída mostra um **ID do certificado** (uma sequência de letras e números). **Copie esse ID.**

Depois, abra `worker\wrangler.toml` deste repositório e substitua `COLE-AQUI-O-ID-DO-CERTIFICADO` pelo ID copiado:

```toml
[[mtls_certificates]]
binding = "MTLS_CERT"
certificate_id = "SEU-ID-AQUI"
```

> O ID do certificado não é segredo, mas não é necessário publicá-lo; ele fica no `wrangler.toml` apenas para o deploy.

---

## Passo 4 — Cadastrar os Secrets do Worker

Os secrets **não** ficam em arquivos. Você os digita no terminal e a Cloudflare guarda de forma criptografada. Entre na pasta `worker` do repositório (é ela que contém o `wrangler.toml`):

```powershell
cd C:\caminho\para\seu-repositorio\worker
```

### 4.1 Credenciais do Santander

```powershell
npx wrangler secret put SANTANDER_CLIENT_ID
npx wrangler secret put SANTANDER_CLIENT_SECRET
```

Cada comando pede o valor no terminal (digite ou cole e pressione Enter). Nada aparece na tela.

### 4.2 Token do gateway (a chave que protege o seu Worker)

Esse token é **escolhido por você**. Ele é o que o seu sistema deve enviar para o Worker, e impede que terceiros usem o seu certificado. Gere uma string longa e aleatória no PowerShell:

```powershell
powershell -Command "[guid]::NewGuid().ToString('N')+[guid]::NewGuid().ToString('N')"
```

Copie o resultado (são 64 caracteres) e cadastre-o:

```powershell
npx wrangler secret put SANTANDER_GATEWAY_TOKEN
```

> Guarde esse valor em um gerenciador de senhas. Ele é o "Bearer" que você usará nos testes e que o sistema MHMIXX BOLETOS precisará para falar com o gateway.

---

## Passo 5 — Deploy do Worker

Ainda dentro da pasta `worker`:

```powershell
npx wrangler deploy
```

Ao final, o Wrangler mostra a URL pública, no formato:

```
https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev
```

---

## Passo 6 — Testar o endpoint

Defina a URL e o token do gateway na sessão do PowerShell (o token fica só nesta janela):

```powershell
$url = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev/auth/token"
$gw  = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"
```

### 6.1 Teste com Invoke-RestMethod (PowerShell)

```powershell
Invoke-RestMethod -Method Post -Uri $url -Headers @{ Authorization = "Bearer $gw" }
```

Resposta de **sucesso** (exemplo):

```json
{ "ok": true, "http_status": 200, "expires_at": "2026-01-01T12:00:00.000Z", "expires_in_seconds": 3600 }
```

Resposta de **erro** (exemplo):

```json
{ "ok": false, "http_status": 401, "error": "O Santander recusou a autenticação (HTTP 401)." }
```

### 6.2 Testes de segurança (devem falhar de propósito)

```powershell
# Sem token -> deve responder 401
curl.exe -i -X POST $url

# Rota inexistente -> deve responder 404
curl.exe -i -X POST ($url -replace '/auth/token','/outra') -H "Authorization: Bearer $gw"

# Método GET -> deve responder 405
curl.exe -i $url -H "Authorization: Bearer $gw"
```

Se algum desses testes não responder como indicado, **não use o gateway**: revise o token e o deploy.

---

## Passo 7 — Limpar os arquivos temporários com segurança

Depois do upload (Passo 3), os arquivos `cert.pem` e `key.pem` não são mais necessários. Você pode manter o `.pfx` original guardado em local seguro.

1. Apague os arquivos temporários:

```powershell
cd C:\Certificados-Santander
Remove-Item .\cert.pem, .\key.pem
```

2. Esvazie a **Lixeira** do Windows (os arquivos apagados ainda podem estar lá).

> **Observação honesta:** no Windows (NTFS), apagar um arquivo remove a referência a ele, mas não garante a destruição física dos dados no disco (SSDs e cópias de sistema podem reter fragmentos). Para um certificado, o mais seguro é **revogar e reemitir** o certificado junto ao Santander se houver suspeita de vazamento. Apagar os `.pem` é a limpeza mínima recomendada.

3. Confirme que nenhum certificado entrou no repositório:

```powershell
cd C:\caminho\para\seu-repositorio
git status
git ls-files | Select-String -Pattern '\.(pfx|p12|pem|key)$'
```

O segundo comando não deve mostrar nada. Se algum arquivo aparecer, **não faça commit**: remova-o do índice com `git rm --cached <arquivo>` e apague-o do disco.

---

## Solução de problemas

| Sintoma | Causa provável |
|---|---|
| `401` no teste | Bearer ausente ou diferente do `SANTANDER_GATEWAY_TOKEN`. |
| `404` em `/auth/token` | URL digitada errada, ou deploy não feito. |
| `502` com HTTP 401/403 do Santander | Client ID/Secret incorretos ou certificado não associado ao cliente no portal. |
| `502` de conexão | Certificado (`certificate_id`) incorreto no `wrangler.toml` ou certificado não enviado. |
| `500` "Credenciais ... não configuradas" | Algum secret não foi cadastrado (Passo 4). |
| OpenSSL: "unsupported" / "RC2" | Use `-legacy` no comando do Passo 2. |

Para ver se algo mudou no deploy, rode `npx wrangler deploy` de novo. Não há logs persistidos por padrão neste Worker — isso é intencional, para não registrar dados sensíveis.
