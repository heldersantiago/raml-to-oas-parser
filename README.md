# RAML → OAS 3.0 Migration Toolkit

Toolkit completo para migração de especificações RAML 1.0 para OpenAPI Specification (OAS) 3.0, incluindo conversão em lote, refactoring automático de components e validação com Spectral.

---

## Pré-requisitos

```bash
# Node.js ≥ 14
node --version

# Instalar dependências do toolkit
npm install

# Instalar Spectral globalmente
npm install -g @stoplight/spectral-cli
```

---

## Estrutura de directórios

```
raml-to-oas/
├── scripts/
│   ├── convert.js              # Conversor RAML → OAS (webapi-parser + reusabilidade)
│   ├── oas-externalize.js      # Extrai components para ficheiros/pasta externos
│   └── refactor-components.js  # Refactor adicional em OAS já gerado
├── spectral/
│   └── .spectral.yaml          # Ruleset de validação OAS pós-migração
├── .github/workflows/
│   └── raml-to-oas.yml         # Pipeline CI/CD GitHub Actions
├── apis/                       # ← Colocar aqui os ficheiros RAML
├── oas-output/                 # ← Output gerado automaticamente
│   ├── _shared/components/     # Components partilhados entre APIs
│   └── <api-name>/
│       ├── openapi.yaml        # Entrada principal da API
│       └── components/         # schemas, parameters, responses, ...
└── package.json
```

---

## Uso rápido

### Pipeline completo (converter + lint)

```bash
npm run pipeline
```

### Só converter

```bash
npm run convert
# ou um único ficheiro:
npm run convert:single -- ./apis/minha-api.raml

# Desactivar extracção para ficheiros externos (um único .yaml):
node scripts/convert.js --input ./apis --output ./oas-output --no-externalize
```

### Refactor (extrair components duplicados)

```bash
# Ver o que seria alterado sem escrever:
npm run refactor:dry

# Aplicar as alterações:
npm run refactor
```

### Validação Spectral

```bash
# Apenas erros (falha se houver errors):
npm run lint

# Erros + warnings (mais rigoroso):
npm run lint:warn
```

---

## O problema do "achatamento" de traits

O maior desafio da migração é que **nenhum converter preserva a reutilização de traits RAML**.

### Antes (RAML)

```yaml
traits:
  paginated:
    queryParameters:
      page: { type: integer }
      size: { type: integer }

/orders:
  get:
    is: [paginated]   # ← referência

/products:
  get:
    is: [paginated]   # ← referência
```

### Após conversão automática (OAS — problemático)

```yaml
paths:
  /orders:
    get:
      parameters:
        - name: page          # copiado inline
          in: query
          schema: { type: integer }
        - name: size
          in: query
          schema: { type: integer }
  /products:
    get:
      parameters:
        - name: page          # copiado novamente
          in: query
          schema: { type: integer }
        - name: size
          in: query
          schema: { type: integer }
```

### Após `refactor-components.js` (OAS — correcto)

```yaml
components:
  parameters:
    QueryPage:
      name: page
      in: query
      schema: { type: integer }
    QuerySize:
      name: size
      in: query
      schema: { type: integer }

paths:
  /orders:
    get:
      parameters:
        - $ref: '#/components/parameters/QueryPage'
        - $ref: '#/components/parameters/QuerySize'
  /products:
    get:
      parameters:
        - $ref: '#/components/parameters/QueryPage'
        - $ref: '#/components/parameters/QuerySize'
```

---

## Mapeamento RAML → OAS

| Conceito RAML | Equivalente OAS 3.0 | Automatizável? |
|---|---|---|
| `types:` DataTypes | `components/schemas` | ✅ Sim |
| `traits:` | `components/parameters` + `$ref` | ⚠️ Parcial (refactor.js) |
| `resourceTypes:` | Achatado inline | ❌ Manual |
| Libraries (`uses:`) | `$ref` externo | ✅ Sim |
| Herança (`type: Base`) | `allOf + $ref` | ✅ Sim |
| Union types (`A \| B`) | `oneOf / anyOf` | ✅ Sim |
| Security Schemes | `components/securitySchemes` | ✅ Sim |
| Annotations | `x-*` extensions | ⚠️ Parcial |
| Overlays/Extensions | `x-*` ou ficheiro separado | ❌ Manual |

---

## Configuração do Spectral

O ficheiro `spectral/.spectral.yaml` inclui regras específicas para pós-migração:

| Regra | Severidade | Porquê |
|---|---|---|
| `oas3-operation-id` | error | Obrigatório para code generation |
| `oas3-request-body-content` | error | Frequentemente perdido na conversão |
| `oas3-no-empty-ref` | error | Bug comum de conversão em lote |
| `oas3-operation-summary` | warn | trait titles do RAML perdem-se |
| `oas3-schema-description` | warn | Descriptions do RAML nem sempre migram |
| `oas3-operation-tags` | warn | Para organização da documentação |
| `oas3-schema-type` | warn | Schemas sem type após achatamento |

---

## CI/CD (GitHub Actions)

O workflow `.github/workflows/raml-to-oas.yml` corre automaticamente em:
- Push com alterações em `apis/**/*.raml`
- Pull Requests com alterações em RAML
- Dispatch manual

### Configurar APIMatic (opcional, melhor qualidade)

1. Criar conta em [apimatic.io](https://www.apimatic.io)
2. Obter API token
3. Adicionar segredo no GitHub: `Settings → Secrets → APIMATIC_AUTH`

---

## Resolução de problemas comuns

### `webapi-parser not found`
```bash
npm install webapi-parser
```

### Erro: `Cannot resolve library`
Os ficheiros `.raml` de libraries devem estar acessíveis pelo path relativo definido em `uses:`. Confirmar que os `_*.raml` estão na mesma pasta.

### Spectral: `oasOpIdUnique is not a function`
```bash
npm install -g @stoplight/spectral-cli@latest
```

### Output com schemas sem `type`
Normal após conversão de union types RAML. Rever manualmente e usar `oneOf` ou `anyOf` conforme o caso.
