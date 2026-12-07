# Gateway mTLS do Santander (Cloudflare Worker) — Sandbox e Produção

Este Worker é um **gateway** que recebe uma requisição autenticada, faz a autenticação OAuth 2.0 (`client_credentials`) no Santander **usando o seu certificado de cliente (mTLS)** e devolve apenas o status e a validade do token. A partir da Etapa 04 (v0.0.10), ele também expõe as rotas de **produção**, com secrets exclusivos e cache de token independente.

- Você faz o deploy **na sua máquina Windows**, com a sua conta Cloudflare (plano gratuito). Nada disso é implantado pelo projeto.
- O Worker **não** expõe proxy genérico. Rotas existentes (todas autenticadas pelo mesmo Bearer `SANTANDER_GATEWAY_TOKEN`):
  - **Sandbox:** `POST /auth/token` e `GET /bills`
  - **Produção (Etapa 04):** `POST /production/auth/token` e `GET /production/bills`
- Os destinos são fixos no código: Sandbox em `trust-sandbox.api.santander.com.br`; Produção em `trust-open.api.santander.com.br`.
- O token de acesso fica só na memória do Worker, em **caches separados por ambiente**, e **nunca** é devolvido ou registrado. Uma falha de autenticação de produção não afeta o token do Sandbox (e vice-versa).
- **Secrets exclusivos por ambiente:** Sandbox usa `SANTANDER_CLIENT_ID` / `SANTANDER_CLIENT_SECRET`; Produção usa `SANTANDER_PROD_CLIENT_ID` / `SANTANDER_PROD_CLIENT_SECRET` (não reutiliza os do Sandbox). Nas consultas de produção, o header `X-Application-Key` recebe o `SANTANDER_PROD_CLIENT_ID`.
- **bankNumber (v0.0.13, ambos os ambientes):** string de **1 a 13 dígitos** (schema oficial `BankNumber`, pattern `^[0-9]{1,13}$`). Zeros à esquerda e dígito verificador são **preservados** (nunca convertido para inteiro); o separador de apresentação `-` é removido (ex.: `000000002533-0` → `0000000025330`, `0000000024350` → `0000000024350`).
- **Consulta detalhada (v0.0.13):** `GET /bill-detail` (Sandbox) e `GET /production/bill-detail` (Produção) implementam a operação oficial `GET /bills/{bill_id}?tipoConsulta=bankslip`, com `bill_id = <beneficiaryCode>.<bankNumber>` (parâmetro `BillId` do YAML).
- **Segunda via em PDF (v0.0.18, ETAPA 06):** `POST /production/bill-pdf` — implementada; detalhes na seção "ETAPA 06" ao final deste README.
- **Consulta de Workspaces (v0.0.24, somente leitura):** `GET /production/workspaces` — detalhes na seção "v0.0.24" ao final deste README.
- **Criação ÚNICA e controlada de Workspace (v0.0.27):** `POST /production/workspaces` — detalhes na seção "v0.0.27" ao final deste README. **Execução manual, uma única vez** (o responsável usa o comando autorizado documentado lá; nada é criado automaticamente).
- **Consulta COLETIVA de boletos da Workspace (v0.0.28, ampliada na v0.0.30; somente leitura):** `GET /production/workspaces/bank-slips` — detalhes na seção "v0.0.30" ao final deste README.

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
npx wrangler mtls-certificate upload --cert cert.pem --key key.pem --name santander-client-v2
```

A saída mostra um **ID do certificado** (uma sequência de letras e números). **Copie esse ID.**

O certificado em uso neste projeto é o **`santander-client-v2`**, com o `certificate_id` `7b62aa0c-56fc-46f3-bbb4-8fc9e61f6e2c`, já registrado em `worker\wrangler.toml`:

```toml
[[mtls_certificates]]
binding = "MTLS_CERT"
certificate_id = "7b62aa0c-56fc-46f3-bbb4-8fc9e61f6e2c"
```

Se você gerar um novo certificado, substitua o `certificate_id` pelo ID retornado no upload.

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

### 4.1.1 Credenciais de PRODUÇÃO (Etapa 04)

As rotas de produção usam secrets **exclusivos** — não reutilizam os do Sandbox. Se ainda não cadastrou:

```powershell
npx wrangler secret put SANTANDER_PROD_CLIENT_ID
npx wrangler secret put SANTANDER_PROD_CLIENT_SECRET
```

Sem eles, `POST /production/auth/token` responde `500` com `error_stage: "config"`. As rotas do Sandbox continuam funcionando normalmente mesmo sem os secrets de produção, e vice-versa.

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

Resposta de **erro** (exemplo de erro HTTP do Santander):

```json
{
  "ok": false,
  "error_stage": "http",
  "http_status": 401,
  "error": "O Santander recusou a autenticação (HTTP 401).",
  "content_type": "application/json",
  "oauth_error": "invalid_client",
  "oauth_error_description": "Client authentication failed",
  "upstream_message": "Client authentication failed",
  "trace_header": "x-request-id",
  "trace_id": "abc123",
  "elapsed_ms": 412
}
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

## Diagnóstico de erros (como ler a resposta de erro)

Quando o gateway não consegue o token, a resposta de erro traz campos para descobrir a causa. Nenhum deles contém segredos, token, certificado ou chave; mensagens são truncadas (máximo de 200 caracteres) e o corpo bruto do Santander nunca é devolvido.

| Campo | O que significa |
|---|---|
| `error_stage` | Onde falhou: `transport`, `http`, `redirect`, `response` ou `config`. |
| `http_status` | Código HTTP que o Santander devolveu. `null` quando não houve resposta (`transport`) ou a falha é de configuração. |
| `content_type` | `Content-Type` da resposta do Santander. Ajuda a ver se veio JSON, HTML (página de erro de proxy/WAF) etc. |
| `oauth_error` | Código OAuth do corpo (ex.: `invalid_client`, `unauthorized_client`, `invalid_request`). |
| `oauth_error_description` | Descrição OAuth do corpo, sanitizada. |
| `upstream_message` | Mensagem curta do Santander (de `error_description`, `message`, `detail` ou do texto, sanitizada). |
| `trace_header` / `trace_id` | Nome e valor do header de rastreamento (`x-trace-id`, `x-request-id`, `request-id`, `x-correlation-id`, `traceparent` ou `cf-ray`), se o Santander devolveu um. Guarde para citar ao suporte do Santander. |
| `elapsed_ms` | Tempo, em milissegundos, entre o envio ao Santander e a resposta (ou a falha de transporte). |
| `transport_message` | Só em `error_stage: "transport"`: mensagem da exceção de conexão, sanitizada. |
| `location_host` | Só em `error_stage: "redirect"`: host (sem caminho) para onde o Santander tentou redirecionar. |

### Como interpretar

- **`error_stage: "transport"`** (sem `http_status`): a conexão mTLS falhou antes de qualquer resposta HTTP. Causas típicas: certificado não enviado ao Cloudflare, `certificate_id` errado no `wrangler.toml`, cadeia de certificados incompleta ou rede. Não é problema de Client ID/Secret.
- **`error_stage: "http"`** (com `http_status`): o TLS funcionou e o Santander respondeu com erro. Olhe `oauth_error` e `upstream_message`:
  - `invalid_client` / 401 / 403: Client ID/Secret incorretos ou certificado não associado ao cliente no portal.
  - HTTP 500 sem `oauth_error`: erro interno do Santander; use `trace_id` e `elapsed_ms` para registrar o caso no suporte.
  - `content_type` em HTML: a resposta veio de uma página intermediária, não da API.
- **`error_stage: "redirect"`**: o Santander respondeu com 3xx. O gateway **não segue** o redirecionamento (isso impediria o envio seguro do certificado e das credenciais a outro destino). Verifique a URL de destino fixa no código e o `location_host`.
- **`error_stage: "response"`**: o Santander respondeu com sucesso (2xx), mas o corpo não é JSON ou não traz `access_token` válido.
- **`error_stage: "config"`**: algum secret (`SANTANDER_CLIENT_ID` ou `SANTANDER_CLIENT_SECRET`) não foi cadastrado (Passo 4).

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

---

## ETAPA 03.1 — Nova rota: consulta individual de boleto (Nosso Número)

A partir da versão 0.0.9 do painel, o Worker também expõe a consulta detalhada de um boleto pelo Nosso Número:

- **Rota do Worker:** `GET /bills?beneficiaryCode={convenio}&bankNumber={nossoNumero}`
- **Endpoint Santander (fixo):** `GET https://trust-sandbox.api.santander.com.br/collection_bill_management/v2/bills?beneficiaryCode={convenio}&bankNumber={nossoNumero}`
- **Autenticação de entrada:** o mesmo Bearer compartilhado (`SANTANDER_GATEWAY_TOKEN`) da rota `POST /auth/token`.
- **Access Token:** obtido e mantido internamente pelo Worker (mesmo fluxo já homologado em `/auth/token`).
- **mTLS:** mesmo binding `MTLS_CERT` homologado (nenhum certificado ou secret novo é necessário).
- **Produção bloqueada:** o destino é fixo no código e aponta só para o Sandbox. Não há parâmetro de ambiente para trocar o destino.

### Publicação manual (a partir da pasta do repositório, na sua máquina)

```powershell
git pull
cd worker
npx wrangler deploy
```

### Validação da nova rota (PowerShell)

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"

# Consulta individual — informe convênio e Nosso Número de um boleto de teste real do Sandbox
curl.exe -i "$base/bills?beneficiaryCode=SEU_CONVENIO&bankNumber=SEU_NOSSO_NUMERO" -H "Authorization: Bearer $gw"

# Sem token -> deve responder 401
curl.exe -i "$base/bills?beneficiaryCode=X&bankNumber=Y"

# /auth/token continua igual -> deve responder 200 com ok:true
Invoke-RestMethod -Method Post -Uri "$base/auth/token" -Headers @{ Authorization = "Bearer $gw" }
```

Resposta de **sucesso** (resumo dos campos devolvidos pelo Santander, sanitizados):

```json
{
  "ok": true,
  "bill": {
    "bill_id": "...",
    "bank_number": "...",
    "your_number": "...",
    "status": "...",
    "due_date": "...",
    "nominal_value": "...",
    "payer": { "name": "...", "document": { "type": "CPF|CNPJ", "number": "..." } },
    "paid": { "date": "...", "value": "..." }
  }
}
```

### Rollback (voltar para a versão homologada 0.0.8 do Worker)

```powershell
git log --oneline -- worker/src/worker.js   # localize o commit da versão homologada 0.0.8
git checkout <hash-do-commit-0.0.8> -- worker/src/worker.js
cd worker
npx wrangler deploy
cd ..
git checkout -- worker/src/worker.js
```

Isso reimplanta exatamente o código homologado da 0.0.8 (rota única `POST /auth/token`), sem alterar secrets, certificado ou `wrangler.toml`.

---

## ETAPA 04 — Rotas de produção (a partir da v0.0.10)

O Worker expõe as rotas de produção com destino **fixo** em `https://trust-open.api.santander.com.br`. Nenhum parâmetro troca o destino: o ambiente é definido pelo caminho da rota.

| Rota | Método | Destino fixo (Santander) |
|---|---|---|
| `/production/auth/token` | POST | `https://trust-open.api.santander.com.br/auth/oauth/v2/token` |
| `/production/bills` | GET | `https://trust-open.api.santander.com.br/collection_bill_management/v2/bills` |
| `/bill-detail` (Sandbox) | GET | `https://trust-sandbox.api.santander.com.br/collection_bill_management/v2/bills/{bill_id}?tipoConsulta=bankslip` |
| `/production/bill-detail` | GET | `https://trust-open.api.santander.com.br/collection_bill_management/v2/bills/{bill_id}?tipoConsulta=bankslip` |

### Publicação manual do Worker (git pull → cd worker → npx wrangler deploy)

O Worker **não** é publicado automaticamente por este projeto. Após cada versão que altera `worker/src/worker.js`, publique manualmente na sua máquina:

```powershell
git pull
cd worker
npx wrangler deploy
```

Até publicar, as rotas novas (`/bill-detail` e `/production/bill-detail`) respondem 404 no gateway atual — o painel mostra o erro sanitizado, e o restante (token, consulta básica) continua funcionando como antes.

- **Autenticação de entrada:** o mesmo Bearer `SANTANDER_GATEWAY_TOKEN` das rotas do Sandbox.
- **mTLS:** o mesmo binding `MTLS_CERT` (`santander-client-v2`); nenhum certificado novo.
- **Secrets:** exclusivos de produção (`SANTANDER_PROD_CLIENT_ID` / `SANTANDER_PROD_CLIENT_SECRET`); `X-Application-Key` nas consultas de produção recebe `SANTANDER_PROD_CLIENT_ID`.
- **Cache de token:** independente por ambiente (`cachedProdToken` / `pendingProdRequest`), sem compartilhar nada com o Sandbox.

### Validação (PowerShell) — rotas de produção

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"

# Token de produção
Invoke-RestMethod -Method Post -Uri "$base/production/auth/token" -Headers @{ Authorization = "Bearer $gw" }

# Consulta individual de produção (convênio + Nosso Número sem dígito verificador)
curl.exe -i "$base/production/bills?beneficiaryCode=SEU_CONVENIO&bankNumber=2558" -H "Authorization: Bearer $gw"

# Sem token -> 401 (igual ao Sandbox)
curl.exe -i "$base/production/bills?beneficiaryCode=X&bankNumber=2558"

# As rotas do Sandbox continuam intactas
Invoke-RestMethod -Method Post -Uri "$base/auth/token" -Headers @{ Authorization = "Bearer $gw" }
```

Resposta de **sucesso** do token de produção:

```json
{ "ok": true, "environment": "production", "http_status": 200, "expires_at": "2026-01-01T12:00:00.000Z", "expires_in_seconds": 3600 }
```

---

## ETAPA 05 — Consulta detalhada do pagador (a partir da v0.0.13)

Nova rota no Worker, espelhando a operação oficial `GET /bills/{bill_id}?tipoConsulta=bankslip`:

| Rota | Método | Uso |
|---|---|---|
| `/bill-detail?beneficiaryCode={convenio}&bankNumber={nossoNumero}` | GET | Sandbox |
| `/production/bill-detail?beneficiaryCode={convenio}&bankNumber={nossoNumero}` | GET | Produção |

- O Worker monta o `bill_id` como `<beneficiaryCode>.<bankNumber>` (parâmetro `BillId` do YAML) e envia `tipoConsulta=bankslip`.
- A resposta inclui `payerData` (nome, documento, tipo, endereço), `bankslipData` (linha digitável, código de barras) e demais campos do exemplo oficial.
- **Mesma autenticação de entrada** (Bearer `SANTANDER_GATEWAY_TOKEN`), **mesmo mTLS** (`MTLS_CERT`) e cache de token por ambiente — nada do fluxo homologado é alterado.

### Validação (PowerShell)

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"

# Sandbox (boleto de teste real do Sandbox)
curl.exe -i "$base/bill-detail?beneficiaryCode=SEU_CONVENIO&bankNumber=SEU_NOSSO_NUMERO" -H "Authorization: Bearer $gw"

# Produção (boletos reais de homologação: convênio 006261558)
curl.exe -i "$base/production/bill-detail?beneficiaryCode=006261558&bankNumber=0000000024350" -H "Authorization: Bearer $gw"

# Sem token -> 401
curl.exe -i "$base/production/bill-detail?beneficiaryCode=X&bankNumber=Y"
```

A resposta tem a mesma forma das outras rotas de consulta: `ok`, `http_status`, `bill` (com `payer` e `bankslip`), `elapsed_ms` — nunca expõe token, credenciais ou corpo bruto.

---

## ETAPA 06 — Segunda via oficial em PDF (a partir da v0.0.18; arquivo real desde a v0.0.20; allowlist com `cft.santander.com.br` desde a v0.0.22)

Nova rota no Worker, espelhando a operação oficial `POST /bills/{bill_id}/bank_slips`:

| Rota | Método | Uso |
|---|---|---|
| `/production/bill-pdf` | POST | **Produção** (destino fixo `trust-open.api.santander.com.br`) |

### Corpo da requisição (autenticada com Bearer `SANTANDER_GATEWAY_TOKEN`)

```json
{ "bankNumber": "0000000024350", "beneficiaryCode": "006261558", "payerDocumentNumber": "04272598000129" }
```

- **Composição do BillIdPDF — ATENÇÃO, ordem INVERTIDA em relação à consulta detalhada:**
  `bill_id = <BankNumber>.<BeneficiaryCode>` (nosso número primeiro, depois o convênio).
  A consulta detalhada (ETAPA 05) usa `<beneficiaryCode>.<bankNumber>` — não confundir.
  Ex.: convênio `006261558` + Nosso Número retornado `24350` → BillIdPDF `24350.6261558`.
- **`payerDocumentNumber`:** no OpenAPI oficial é **integer/int64, maxLength 15** — o Worker envia `Number(payerDocumentNumber)` quando o documento tem só dígitos (ex.: CNPJ devolvido com 15 posições, `004272598000129`). O hook do backend Skip (`santander_bill_pdf.pb.js`) normaliza o documento (15→14 dígitos para CNPJ, CPF com 11, DV validado) e preserva o original para o corpo bancário.

### Como o PDF chega ao painel (v0.0.20) — download server-side, sem link no navegador

O manual oficial (Guia API de Cobrança v2.5, seção 6.5) informa que o link do PDF tem
validade de **CINCO MINUTOS** e não deve ser exposto ao cliente final. Por isso:

1. O Worker solicita o link ao Santander (`POST /bills/{bill_id}/bank_slips`).
2. **Imediatamente**, o próprio Worker baixa o PDF do link (fetch server-side, sem
   credenciais — o token de acesso nunca é enviado ao armazenamento).
3. O Worker valida: Content-Type `application/pdf`, tamanho (mínimo `%/PDF` do
   cabeçalho, máximo 5 MB) e a assinatura **`%PDF-`** nos primeiros bytes. Erro XML
   ou HTML do armazenamento (ex.: `PublicAccessNotPermitted`) NUNCA é tratado como PDF.
4. O binário volta em `content_base64` (base64 padrão) para o backend Skip, que
   revalida assinatura/tamanho e entrega ao painel. O painel gera um `blob:` local —
   o link temporário do Santander nunca chega ao navegador.
5. **Allowlist de hosts** (download e redirecionamentos): só hosts oficiais comprovados
   — `*.santander.com.br` (incluindo `cft.santander.com.br`, host de distribuição do
   link SAS validado no teste real de v0.0.22) e o host de armazenamento Azure usado
   pelo Santander (`blob.core.windows.net`, `blob.storage.azure.net` e subdomínios).
   `redirect: "manual"` — o Worker nunca segue redirecionamento para host fora da lista.
6. **Diagnóstico sanitizado** em falhas (`download` na resposta): HTTP da solicitação
   do link, HTTP do download, Content-Type, host de origem/destino, presença (não
   valor) de parâmetros de autorização e código de erro do armazenamento. A URL
   completa, a assinatura SAS, tokens e documentos pessoais nunca são registrados.
7. Se o download falhar, a resposta é `error_stage: "download"` com o diagnóstico —
   **sem simular sucesso**.

### Resposta de sucesso (v0.0.20)

```json
{
  "ok": true,
  "content_base64": "JVBERi0xLj…",
  "size_bytes": 18432,
  "content_type": "application/pdf",
  "link_host": "…santander.com.br",
  "generated_at": "…",
  "download": { "…diagnóstico sanitizado…" },
  "http_status": 200,
  "elapsed_ms": 1200
}
```

### Publicação manual (na sua máquina Windows)

O Worker **não é publicado automaticamente** pelo projeto. Para ativar a rota:

```powershell
git pull
cd worker
npx wrangler deploy
```

### Rollback

Para voltar o Worker a uma versão anterior (ex.: antes da ETAPA 06 / v0.0.20):

```powershell
git checkout <hash> -- worker/src/worker.js
cd worker
npx wrangler deploy
```

---

## v0.0.24 — Consulta de Workspaces em Produção (SOMENTE LEITURA)

Nova rota no Worker, espelhando a operação oficial `GET /collection_bill_management/v2/workspaces/`:

| Rota | Método | Uso |
|---|---|---|
| `/production/workspaces` | GET | **Produção** (destino fixo `https://trust-open.api.santander.com.br/collection_bill_management/v2/workspaces/`) |

### Finalidade (somente leitura)

- **Descobrir** se existe uma Workspace de cobrança Santander vinculada ao convênio `006261558`.
- A rota é **estritamente somente leitura**: nenhum Workspace é criado, alterado ou excluído — apenas `GET`, sem corpo e sem parâmetros.
- Reutiliza integralmente o mecanismo homologado: secrets exclusivos de produção (`SANTANDER_PROD_CLIENT_ID` / `SANTANDER_PROD_CLIENT_SECRET`), cache do token (`cachedProdToken` / `pendingProdRequest`), binding mTLS (`MTLS_CERT`) e header `X-Application-Key` com o Client ID de produção.
- **Autenticação de entrada:** o mesmo Bearer `SANTANDER_GATEWAY_TOKEN` das rotas `/production/*`.
- **Diagnóstico sanitizado:** só `http_status`, `elapsed_ms`, `content_type` e headers de rastreamento — nunca token, secrets, Client ID/Secret ou URL completa. Nenhum `console.log`.
- As rotas já homologadas (`/auth/token`, `/bills`, `/bill-detail`, `/production/auth/token`, `/production/bills`, `/production/bill-detail`, `/production/bill-pdf`) **não foram alteradas**.

### Validação (PowerShell) — publicação manual obrigatória

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"

# Consulta de Workspaces (somente leitura)
curl.exe -i "$base/production/workspaces" -H "Authorization: Bearer $gw"

# Sem token -> 401
curl.exe -i "$base/production/workspaces"
```

A rota **só existe após publicar o Worker manualmente** (o projeto nunca publica no Cloudflare por conta própria):

```powershell
git pull
cd worker
npx wrangler deploy
```

Até publicar, `GET /production/workspaces` responde `404` no gateway atual; o restante (rotas homologadas) continua funcionando como antes.

---

## v0.0.27 — Criação ÚNICA e controlada de Workspace em Produção

Nova rota no Worker, espelhando a operação oficial `POST /collection_bill_management/v2/workspaces` (manual "API de Cobrança" v2.2, seção 5.3.1):

| Rota | Método | Uso |
|---|---|---|
| `/production/workspaces` | POST | **Produção** (destino fixo `https://trust-open.api.santander.com.br/collection_bill_management/v2/workspaces`) — a rota só **expõe a capacidade**; a execução real é **manual e única**, pelo responsável |

### Finalidade

- Criar **uma única** Workspace de cobrança para o convênio `006261558`, com o **payload fixo** do `RequestWorkspaceExample` oficial — **nenhum parâmetro bancário do chamador é aceito** (o corpo pode conter apenas `{ "confirm": true }`):

```json
{
  "type": "BILLING",
  "description": "MHMIXX BOLETOS",
  "covenants": [ { "code": "006261558" } ],
  "bankSlipBillingWebhookActive": false,
  "pixBillingWebhookActive": false
}
```

- `webhookURL` **não** é configurado (webhooks de boleto e PIX desativados).
- O campo `id` (UUID) é **opcional** na especificação oficial: quando omitido, o Santander gera e devolve o código na response — por isso o Worker não gera UUID.

### Segurança (obrigatória)

- **Mesma autenticação interna das demais rotas `/production/*`**: Bearer `SANTANDER_GATEWAY_TOKEN`, comparação em tempo constante. **Sem o token, a rota responde `401`** sem chamar o Santander.
- **Confirmação explícita obrigatória**: sem o corpo `{ "confirm": true }`, responde `400` (`error_stage: "confirmation"`) e **não chama o Santander**.
- **Checagem prévia obrigatória**: antes de qualquer POST, reusa a lógica do `GET /production/workspaces` (v0.0.24); se já existir Workspace com o convênio `006261558` no retorno, devolve o `workspace_id` dela com `"already_exists": true` e `"created": false` — **sem criar outra**.
- **Trava em memória** (`workspaceCreateInFlight`): impede criações concorrentes/repetidas na mesma instância do Worker (`409 busy` enquanto um POST está em andamento).
- **Sem retentativa automática do POST**: em timeout/falha de transporte a resposta traz `error_stage: "transport"` e instrui a **reconsultar** `GET /production/workspaces` antes de nova tentativa (a criação pode ter ocorrido no Santander); erros 3xx e HTTP recebem o mesmo aviso.
- **Diagnóstico sanitizado**: só `http_status`, `workspace_id`, `workspace_status`, `covenants`, `covenant`, `error_stage`, `elapsed_ms` e headers de rastreamento — **nunca URL completa, tokens, Client ID/Secret, credenciais ou corpo bruto**.
- Reaproveita integralmente a autenticação Santander Produção homologada: cache `cachedProdToken`/`pendingProdRequest`, binding mTLS (`env.MTLS_CERT.fetch`), secrets `SANTANDER_PROD_CLIENT_ID`/`SANTANDER_PROD_CLIENT_SECRET` e header `X-Application-Key` — **nenhum secret novo**.

### Comando autorizado (PowerShell) — execução ÚNICA

> **Aviso: execute UMA ÚNICA VEZ.** A checagem prévia protege contra duplicidade, mas o POST é a operação real de criação. Depois de `created: true`, **não repita o comando**.

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"

# 1. Reconsulte as Workspaces existentes ANTES de criar (se já houver Workspace
#    do convênio 006261558, NÃO execute o passo 2 — use a existente).
curl.exe -s "$base/production/workspaces" -H "Authorization: Bearer $gw"

# 2. Criação ÚNICA e controlada (exige {"confirm": true} — sem isso, HTTP 400
#    e nada é enviado ao Santander). UMA ÚNICA VEZ.
curl.exe -i -X POST "$base/production/workspaces" -H "Authorization: Bearer $gw" -H "Content-Type: application/json" -d '{\"confirm\": true}'

# 3. Sem token -> 401 (a rota não chama o Santander)
curl.exe -i "$base/production/workspaces"
```

Resposta em sucesso (`HTTP 201`): `ok: true`, `created: true`, `already_exists: false`, `http_status: 201`, `workspace_id` (UUID devolvido pelo Santander), `workspace_status`, `covenants: ["006261558"]` e `elapsed_ms`. Se o id não vier no corpo, confirme em `GET /production/workspaces`.

### Publicação (manual, obrigatória)

```powershell
git pull
cd worker
npx wrangler deploy
```

Até publicar, `POST /production/workspaces` responde `404` no gateway atual; o restante (rotas homologadas) continua funcionando como antes. **Nenhuma rota homologada foi alterada**, nada foi executado automaticamente e nenhum secret/certificado/webhook foi modificado.

---

## v0.0.28 — Consulta COLETIVA de boletos da Workspace em Produção (SOMENTE LEITURA)

Nova rota no Worker, espelhando a operação oficial `GET /collection_bill_management/v2/workspaces/{workspaceId}/bank_slips` (arquivo `Santander_API_Cobranca_OpenAPI.txt`):

| Rota | Método | Uso |
|---|---|---|
| `/production/workspaces/bank-slips` | GET | **Produção** (destino fixo `https://trust-open.api.santander.com.br/collection_bill_management/v2/workspaces/65507282-a001-4502-b536-d461d2c6afcb/bank_slips`) |

### Finalidade (somente leitura)

- **Comprovar experimentalmente** se a API Santander de Produção permite listar **coletivamente** boletos ativos e vencidos, inclusive aqueles registrados originalmente pelo SIC.
- **Aviso importante da documentação Santander:** a consulta coletiva inicialmente está disponível **apenas para o status LIQUIDADO**. O objetivo deste teste é verificar se o status **ATIVO** já está disponível em Produção. A rota **NÃO substitui** automaticamente ATIVO por LIQUIDADO — o parâmetro é repassado exatamente como informado.
- A Workspace ID é **FIXA no código** (`65507282-a001-4502-b536-d461d2c6afcb`, criada em homologação na v0.0.27 com HTTP 201, status ACTIVE, tipo BILLING, convênio 006261558) — **nenhum parâmetro de workspace é aceito do chamador**.
- **Estritamente somente leitura:** nenhum Workspace é criado/alterado, nenhum boleto é emitido/alterado/baixado, nenhum webhook é ativado — apenas `GET`.

### Parâmetros (query string) e validações

| Parâmetro | Valores aceitos | Inválido → HTTP 400 |
|---|---|---|
| `status` | `ATIVO` ou `LIQUIDADO` (case-insensitive) | status fora dessa lista |
| `dueDateInitial` | data `YYYY-MM-DD` (ex.: `2026-11-28`) | formato inválido |
| `dueDateFinal` | data `YYYY-MM-DD` (ex.: `2026-12-06`) | formato inválido ou anterior à inicial |
| `_limit` | inteiro entre **1 e 50** | 0, negativo, não inteiro ou > 50 |
| `_offset` | inteiro **≥ 0** | negativo ou não inteiro |

### Segurança (obrigatória)

- **Mesma autenticação das demais rotas `/production/*`**: Bearer `SANTANDER_GATEWAY_TOKEN`, comparação em tempo constante. **Sem o token, a rota responde `401`** sem chamar o Santander.
- **Autenticação Santander reutilizada integralmente** (nada novo): cache `cachedProdToken`/`pendingProdRequest`, binding mTLS (`env.MTLS_CERT.fetch`), secrets `SANTANDER_PROD_CLIENT_ID`/`SANTANDER_PROD_CLIENT_SECRET` e headers `Authorization: Bearer` + `X-Application-Key`.
- **Timeout ÚNICO** (`AbortSignal.timeout`, 30 s), **sem retentativa automática**.
- **Diagnóstico sanitizado** (`sanitize` existente): só `http_status`, `elapsed_ms`, `content_type` e headers de rastreamento — **nunca URL completa, tokens, credenciais ou dados pessoais**. Nenhum `console.log`.
- **Paginação e dados do Santander preservados**: o corpo de sucesso devolve `result` com a resposta íntegra do Santander (incluindo a paginação) e um eco `query` dos parâmetros validados.

### Comando de homologação (PowerShell) — primeiro teste previsto

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"

# Primeiro teste previsto: status ATIVO (experimental), vencimentos 28/11/2026
# a 06/12/2026. Boleto de referência esperado: MALIBU QUIOSQUE, Nosso Número
# 24350, R$ 332,55, vencimento 28/11/2026, status Ativo.
curl.exe -s "$base/production/workspaces/bank-slips?status=ATIVO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06&_limit=50&_offset=0" -H "Authorization: Bearer $gw"

# Contraprova com o status oficialmente disponível (LIQUIDADO)
curl.exe -s "$base/production/workspaces/bank-slips?status=LIQUIDADO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06&_limit=50&_offset=0" -H "Authorization: Bearer $gw"

# Sem token -> 401 (a rota não chama o Santander)
curl.exe -i "$base/production/workspaces/bank-slips?status=ATIVO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06&_limit=50&_offset=0"

# _limit=51 -> 400 (limite oficial é 1..50)
curl.exe -i "$base/production/workspaces/bank-slips?status=ATIVO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06&_limit=51&_offset=0" -H "Authorization: Bearer $gw"
```

> **Interpretação:** se `status=ATIVO` devolver HTTP 200 com o boleto MALIBU QUIOSQUE (Nosso Número 24350), a consulta coletiva de ativos já está disponível em Produção. Se devolver HTTP 502 com `error_stage: "http"`, o diagnóstico sanitizado (`oauth_error`, `upstream_message` e `http_status`) mostrará a recusa do Santander — o resultado experimental esperado enquanto o status ATIVO não estiver liberado.

### Publicação (manual, obrigatória)

```powershell
git pull
cd worker
npx wrangler deploy
```

Até publicar, `GET /production/workspaces/bank-slips` responde `404` no gateway atual; o restante (rotas homologadas) continua funcionando como antes. **Nenhuma rota homologada foi alterada**, nenhum secret/certificado foi modificado, nada foi executado automaticamente.

---

## v0.0.30 — Consulta COLETIVA: parâmetros opcionais e diagnóstico completo de validação (SOMENTE LEITURA)

Evolução da rota `GET /production/workspaces/bank-slips` (v0.0.28), após a consulta real ter devolvido HTTP 400 (`upstream_message "Validation error"`) em TODOS os testes com o parâmetro `dueDateInitial` informado. A v0.0.30 permite descobrir **exatamente qual parâmetro** o Santander rejeita.

### O que mudou

1. **Todos os parâmetros além de `status` passam a ser OPCIONAIS** e são validados **somente quando informados**; o que não for informado **não é enviado** ao Santander (a query string só contém o que chegou). Consultas só com `status` (ATIVO ou LIQUIDADO, sem datas) continuam aceitas — e qualquer violação de parâmetro responde **400 do próprio gateway, sem chamar o Santander**.
2. **Novos parâmetros oficiais aceitos:** `paymentDateInitial`, `paymentDateFinal` (data de pagamento, `YYYY-MM-DD` estrito), `bankNumber` (1–13 dígitos, Nosso Número) e `clientNumber` (Seu Número, string). `dueDateInitial`/`dueDateFinal` deixam de ser obrigatórios. `_limit` (1–50) e `_offset` (≥ 0) continuam opcionais.
3. **Diagnóstico enriquecido no HTTP 400 do Santander:** o campo `readErrorDetails` agora devolve, além de `oauth_error`/`upstream_message`, os campos novos:
   - `validation_messages` — lista plana com **TODAS** as mensagens de validação do corpo (chaves `message`, `detail`, `description`, `error_message`, `field`, `field_name`, `property`, `reason`, em qualquer aninhamento — não só a primeira);
   - `validation_details` — a **estrutura completa** que o Santander devolver (erros aninhados, `details`, códigos, campos), após **sanitização recursiva** (`sanitizeStructure`): segredos/tokens redigidos, documentos pessoais (CPF/CNPJ) mascarados, tags HTML e caracteres de controle removidos, profundidade e quantidade limitadas.
   - O HTTP original (`http_status`) e o `trace_id` continuam presentes, como antes. O corpo bruto **nunca** é devolvido.
4. **Nada mais muda:** Workspace ID fixo no código, Bearer `SANTANDER_GATEWAY_TOKEN`, mTLS (`MTLS_CERT`), cache de token por ambiente, timeout único de 30 s sem retentativa, `X-Application-Key` — todos preservados. **Nenhuma rota homologada foi alterada.**

### Tabela de parâmetros (v0.0.30)

| Parâmetro | Obrigatório | Valores aceitos | Inválido → HTTP 400 (gateway, sem chamar o Santander) |
|---|---|---|---|
| `status` | **Sim** | `ATIVO` ou `LIQUIDADO` (case-insensitive; repassado sem substituição) | vazio ou fora dessa lista |
| `dueDateInitial` / `dueDateFinal` | Não | `YYYY-MM-DD` estrito (data real) | formato inválido; final < inicial (quando ambos) |
| `paymentDateInitial` / `paymentDateFinal` | Não | `YYYY-MM-DD` estrito (data real) | formato inválido; final < inicial (quando ambos) |
| `bankNumber` | Não | 1 a 13 dígitos (Nosso Número completo) | vazio após trim, não dígito, > 13 dígitos |
| `clientNumber` | Não | string até 50 caracteres (Seu Número) | > 50 caracteres |
| `_limit` | Não | inteiro 1–50 | 0, negativo, não inteiro ou > 50 |
| `_offset` | Não | inteiro ≥ 0 | negativo ou não inteiro |

### Homologação (PowerShell) — cada combinação de filtros

```powershell
$base = "https://mhmixx-boletos-gateway.<seu-subdominio>.workers.dev"
$gw   = Read-Host "Cole o SANTANDER_GATEWAY_TOKEN"
$slips = "$base/production/workspaces/bank-slips"

# (a) SÓ status ATIVO — sem datas (antes obrigatórias; agora opcionais)
curl.exe -s "$slips?status=ATIVO" -H "Authorization: Bearer $gw"

# (b) SÓ status LIQUIDADO — sem datas
curl.exe -s "$slips?status=LIQUIDADO" -H "Authorization: Bearer $gw"

# (c) status + vencimento (dueDateInitial/dueDateFinal)
curl.exe -s "$slips?status=ATIVO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06" -H "Authorization: Bearer $gw"
curl.exe -s "$slips?status=LIQUIDADO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06" -H "Authorization: Bearer $gw"

# (d) status + data de PAGAMENTO (paymentDateInitial/paymentDateFinal) — novo em v0.0.30
curl.exe -s "$slips?status=LIQUIDADO&paymentDateInitial=2026-11-28&paymentDateFinal=2026-12-06" -H "Authorization: Bearer $gw"

# (e) status + bankNumber (Nosso Número completo, com zeros à esquerda) — novo em v0.0.30
curl.exe -s "$slips?status=ATIVO&bankNumber=0000000024350" -H "Authorization: Bearer $gw"

# (f) status + clientNumber (Seu Número) — novo em v0.0.30
curl.exe -s "$slips?status=ATIVO&clientNumber=SEU_NUMERO_INTERNO" -H "Authorization: Bearer $gw"

# (f2) paginação: _limit e _offset
curl.exe -s "$slips?status=ATIVO&_limit=10&_offset=0" -H "Authorization: Bearer $gw"
curl.exe -s "$slips?status=LIQUIDADO&_limit=50&_offset=50" -H "Authorization: Bearer $gw"

# (g1) SEM token -> 401 (a rota não chama o Santander)
curl.exe -i "$slips?status=ATIVO"

# (g2) parâmetro inválido -> 400 do PRÓPRIO gateway (sem chamar o Santander):
#      status fora da lista
curl.exe -i "$slips?status=BAIXADO" -H "Authorization: Bearer $gw"
#      dueDateFinal anterior a dueDateInitial
curl.exe -i "$slips?status=ATIVO&dueDateInitial=2026-12-06&dueDateFinal=2026-11-28" -H "Authorization: Bearer $gw"
#      _limit fora de 1..50
curl.exe -i "$slips?status=ATIVO&_limit=51" -H "Authorization: Bearer $gw"
#      bankNumber não dígito
curl.exe -i "$slips?status=ATIVO&bankNumber=24350X" -H "Authorization: Bearer $gw"
```

> **Leitura do resultado em HTTP 502 (`error_stage: "http"`):** agora o diagnóstico traz `validation_messages` (todas as mensagens) e `validation_details` (estrutura completa sanitizada) — use-os para identificar **qual parâmetro** o Santander rejeitou na consulta coletiva, citando o `trace_id` ao suporte se necessário. Em HTTP 400 do próprio gateway (`error_stage: "validation"`), a violação foi detectada no Worker e o Santander **não foi chamado**.

### Publicação (manual, obrigatória)

```powershell
git pull
cd worker
npx wrangler deploy
```

Até publicar, `GET /production/workspaces/bank-slips` continua com o comportamento da v0.0.28 no gateway atual; o restante (rotas homologadas) funciona como antes. **Nenhuma rota homologada foi alterada**, nenhum secret/certificado foi modificado, nada foi executado automaticamente.
