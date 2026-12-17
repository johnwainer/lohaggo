# Haggo / LoHaggo — Reglas para Claude

> **Antes de empezar cualquier tarea**, este archivo se carga automáticamente. La descripción detallada del proyecto está en `PROJECT.md` (local, no versionado).

---

## Reglas no negociables

### 1. Base de datos
- **Dev local apunta a la DB de PROD** (Supabase `kcuwlsfdqpjjondzgdqp`). No levantar Postgres local salvo que el usuario lo pida.
- **NUNCA** correr `prisma migrate dev`, `prisma migrate deploy`, ni `prisma db push` contra prod. (Bloqueado por hook en `.claude/settings.json`.)
- **Cambios de schema** → siempre delegar al subagent `db-migration-writer`, que genera un `migrations/*.sql` standalone (idempotente + rollback). El usuario lo pega en Supabase SQL Editor.

### 2. Pruebas
- **Local**: `npm run dev` en `localhost:3000` (apunta a DB prod).
- **Final**: validación siempre en `https://lohaggo.com` post-deploy.
- **Type-check** antes de cerrar tarea: `npm run lint`.
- **Smoke 3 paneles**: `/test-panels` (Playwright MCP).

### 3. Deploy
- `git push origin main` → Vercel auto-deploya. **Proyecto correcto**: `https://vercel.com/johns-projects-f95052f7/lohaggo` (NO `pasos-al-exitos-projects/haggo`, ese es viejo).
- `vercel.json` tiene `ignoreCommand` (`scripts/vercel-should-build.sh`): builds se **saltan automáticamente** si solo cambian `.claude/`, `.github/`, `.vscode/`, `*.md`, `.gitignore` o el propio script.
- **`.vercelignore` y `vercel.json` SÍ disparan build** (cambian build env / config). Cambios ahí deben ser pequeños y verificados antes de pushear.
- **Nunca** `git push --force` a `main` (bloqueado por hook).

#### Reglas duras aprendidas (incidente del 2026-05-23 — build falló por `.vercelignore` mal configurado)
- ❌ **NUNCA** poner `*.sql` ni `prisma/` en `.vercelignore`. Las migraciones de Prisma deben llegar al build environment de Vercel; excluirlas rompe el deploy.
- ❌ **NUNCA** poner `scripts/vercel-should-build.sh` (o cualquier script que Vercel ejecute como `ignoreCommand` / `buildCommand`) en `.vercelignore`. Se eliminaría a sí mismo antes de ejecutarse.
- ✅ Cuando edites `scripts/vercel-should-build.sh` o `.vercelignore`, **siempre** correr `bash scripts/vercel-should-build.sh` localmente antes de pushear, y verificar exit code esperado (0 = skip, 1 = build).
- ✅ Si un commit de tooling-only se debe saltar, validar con `git diff --name-only HEAD^ HEAD` que solo aparecen archivos en la lista de skip.
- ✅ Tras un push, si quieres confirmar que el build se completó/saltó: `curl -s "https://api.github.com/repos/johnwainer/lohaggo/commits/<sha>/status"` muestra el estado de Vercel sin necesidad del dashboard.

#### Reglas duras aprendidas (incidente del 2026-09-24 — clics perdidos al navegar y volver)
- ❌ **NUNCA** hacer que `public/sw.js` responda desde caché a `/api/*` (son datos de cada usuario) ni a los datos internos de Next.js: peticiones con `?_rsc=`, header `RSC: 1`, `Next-Router-Prefetch` o `Next-Router-State-Tree`. Un payload RSC viejo servido desde caché deja la página visible pero sin responder a clics, sin errores en consola (pasó en admin, sitio, clientes y socios).
- ✅ El SW solo cachea `/_next/static/` (cache-first), imágenes y los archivos de `PRECACHE_URLS`; las navegaciones van network-first (offline como respaldo).
- ✅ Cualquier cambio de estrategia de caché en `sw.js` sube la versión (`lohaggo-vN`) para purgar las cachés viejas en los navegadores.

#### Reglas duras aprendidas (incidente del 2026-09-27 — el agente de WhatsApp pedía confirmación sin fin)
- ❌ **NUNCA** asumir que el modelo ve sus llamadas a herramientas de turnos anteriores: el historial que recibe es solo texto. Tras el «sí», volvía a proponer con `confirmado: false` y preguntaba otra vez (5 propuestas, 0 solicitudes creadas).
- ✅ Toda herramienta con confirmación debe funcionar sin ese historial: lo pendiente se inyecta en el prompt (`pendingActionsText`) y el servidor ejecuta lo propuesto ante un sí claro (`isClearYes` + `sameActionCore` en `runPlatformTool`).
- ✅ Al crear o cambiar una herramienta con `confirm: true`, probar el flujo completo en varios turnos (proponer → «sí» → ejecutada), no solo la primera llamada.

#### Reglas duras aprendidas (revisión completa del 2026-09-29)
- ❌ **NUNCA** mostrar `scheduledDate`, `preferredDate` o `proposedDate` con `new Date(x).toLocaleDateString()` sin `timeZone: 'UTC'`. Se guardan como el día de Bogotá a las 00:00 UTC y en Colombia salen un día antes.
- ✅ Fechas de servicio: guardar con `dateOnlyUtc` y la hora aparte en `*Time` (09:00 si no hay); mostrar con `formatCalendarDay` / `formatBookingWhen` / `bookingWhen` de `lib/bookings/when.ts` (aceptan también filas viejas con fecha y hora completas).
- ❌ **NUNCA** vincular un chat (WhatsApp, Messenger, Instagram) a una cuenta ADMIN ni a un teléfono que tengan varias cuentas. Un chat de admin llegaba a cualquier reserva por su referencia de 6 letras. `actorFor` trata a un admin como no vinculado y `userByPhone` exige una sola cuenta activa de cliente o socio.
- ❌ **NUNCA** devolver al navegador un `include` con `user: true`: trae el hash de la contraseña. Seleccionar solo los campos que se muestran (`{ id, name, email, phone }`) y enmascarar cuentas bancarias con `maskAccountNumber`.

#### Reglas duras aprendidas (incidente del 2026-10-01 — un reel de prueba dejó la cuenta de Instagram «con error»)
- ❌ **NUNCA** tratar un error de permiso de Meta (código 10 o 200–299) en una acción concreta como token roto: no se marca la cuenta en ERROR ni se degrada el agente. Meta negó los reels de prueba («Application does not have permission for this action») y eso pasó la cuenta a ERROR y el agente a copiloto, aunque todo lo demás publicaba bien.
- ✅ Solo el código 190 y los subcódigos de token (458–467, 492) marcan la cuenta como rota (`classifyGraphError` en `lib/marketing/publisher-core.ts`).
- ✅ Antes de ofrecer un formato u opción nueva de Meta, probarla con «Probar con Meta» (`lib/marketing/preflight.ts`), que no publica nada.
- ❌ Un aviso guardado (degradación del agente, estado de cuenta) **NUNCA** debe quedarse pegado hasta el próximo cron: por ese mensaje se desconectaron y reconectaron las 3 cuentas y 38 publicaciones y el agente quedaron apuntando a ids borrados. Diagnosticar recalcula la degradación al instante.
- ✅ Al conectar o diagnosticar una cuenta de Meta corre `adoptOrphans` (`lib/marketing/reconnect.ts`): publicaciones sin cuenta vuelven a la suya y el agente deja ids que ya no existen (`healAccountIds`).

#### Reglas duras aprendidas (incidente del 2026-10-13 — el agente de la bandeja no respondió durante 4 días)
- ❌ **NUNCA** asumir que una herramienta que acepta OpenAI la acepta Claude. Al pasar Claude a proveedor principal, cada turno del agente devolvía 400 (`minimum`/`maximum` en parámetros `integer`, y más de 20 herramientas `strict`) y cada mensaje de cliente terminaba en «Te comunico con una persona».
- ✅ Todas las herramientas hacia Claude pasan por `anthropicSafeTools` (`lib/ai/providers/anthropic.ts`): quita los rangos de enteros (el código valida) y el modo estricto si son más de 20.
- ✅ Tras cambiar el proveedor o el modelo de IA, probar el agente con el simulador del admin (`/api/admin/ai/agents/[id]/test`), no solo «Probar modelo» (que va sin herramientas).
- ✅ Un fallo del agente con un cliente abre un incidente crítico `ai:agent-failing` (aviso por WhatsApp a los admins); nunca debe quedar solo en un evento de la conversación.

#### Reglas duras aprendidas (incidente del 2026-10-26 — socios que viajaban y el cliente no aparecía)
- ❌ **NUNCA** dejar que un socio salga hacia una cita que el cliente no re-confirmó: la garantía de cita (`lib/bookings/followups.ts`, paso «appointment») pide confirmar el día anterior a las 6 p. m., insiste 3 h antes, deja la cita «en espera» 90 min antes y la cancela 1 h después como falta del cliente.
- ✅ El socio avisa «Voy a salir» y solo sale con el «aquí estaré» del cliente; sin respuesta en 10 min puede liberar la reserva sin falta. Un cliente que ya confirmó nunca se libera por no responder un mensaje más.
- ✅ Esos avisos son `critical` (app, push, correo, SMS y WhatsApp, respetando STOP); de noche al cliente solo por la app. Cuando el socio recibió «no salgas», nunca se le pregunta «¿llegaste?» ni recibe falta.

#### Reglas duras aprendidas (revisión de clientes orgánicos del 2026-11-09)
- ❌ **NUNCA** dejar que el mensaje de traspaso de la IA marque la conversación como respondida: un cliente esperó 4 días porque el chat salía de «Por responder». Un traspaso deja `awaitingReply` y lo vigila la escalera de `lib/inbox/escalation.ts` (10 min, 30 min, 2 h).
- ❌ **NUNCA** mostrar a un socio la dirección exacta ni el nombre completo del cliente antes de reservar: todo listado de oportunidades pasa por `toPartnerOpportunity` / `approximateAddress` (también en el agente de IA).
- ✅ La duración de una solicitud sale de `lib/service-requests/lifetime.ts` (fecha deseada, mínimo 48 h, máximo 7 días, tope total 14 días); las solicitudes sin propuestas amplían la convocatoria (`lib/service-requests/reach.ts`) en vez de vencer.

#### Reglas duras aprendidas (incidente del 2026-11-09 — el bot pedía un código que nunca se envió)
- ❌ **NUNCA** dejar que el bot diga «te envié un código» cuando no se envió: `startLink` responde igual exista o no la cuenta (anti-enumeración) y el cliente esperó un código imposible (7 «envíos», 1 código real en 30 días).
- ✅ En WhatsApp, si el número del chat no tiene cuenta, se le dice (escribe desde él, no filtra nada) y se crea su cuenta de cliente solo con el nombre (`placeholderEmail`): crear una solicitud nunca exige código.
- ✅ El código se lee del texto (`extractLinkCode`: «511 002», «mi código es 511002»); lo que no es código no gasta intento.
- ✅ Un «sí» horas después confirma la propuesta solo si fue la primera respuesta y nada se dijo después (`awaitingProposal`); nunca para pagos, cuenta bancaria ni cancelar (`NO_LATE_YES_TOOLS`).
- ✅ Un traspaso técnico («Respuesta vacía», error del proveedor) no bloquea a la IA para siempre: tras 24 h retoma si el cliente vuelve a escribir; si pidió una persona, sigue siendo de una persona.

#### Reglas duras aprendidas (revisión de marketing y bandeja del 2026-11-09)
- ❌ **NUNCA** dejar que una pieza obligatoria del día dependa solo de las horas base del canal: con <8 piezas medidas solo había martes a viernes, 5 h, y no cabían 6 piezas diarias (3–8 nov sin publicar). Las obligatorias usan todos los días y horas permitidos; las historias tienen su propio carril.
- ✅ El vigilante (`publishingWatchdog`) rellena lo que falta (`config.watchdog.autoFill`), no solo avisa. Todo incidente guardado tiene una condición que lo cierra sola (detectores y hallazgos de Haggo).
- ❌ **NUNCA** dejar que el árbitro publique sin la revisión editorial obligatoria: primero la vuelve a correr.
- ✅ Una falla de la IA con un cliente devuelve el chat a «Por responder» (`lib/inbox/ai-failure.ts`) y abre `ai:agent-failing`; ese incidente no se puede apagar en la configuración.
- ✅ Los tiempos de la bandeja (escalamiento, horario, vencido, cierre, encuesta, visión, recordatorio) se editan en «Configuración de la bandeja» (`InboxSettings`, `lib/inbox/settings.ts`); el código siempre cae a los valores por defecto.
- ❌ **NUNCA** enviar correo a una dirección `@clientes.lohaggo.com` (cuentas nacidas por WhatsApp): `isPlaceholderEmail` antes de cada envío.

#### Reglas duras aprendidas (incidente del 2026-11-10 — la base de datos «de solo lectura»)
- ❌ **NUNCA** correr `SET SESSION …` (ni `SET` sin `LOCAL`) contra prod por `DATABASE_URL`: va por el pooler de Supabase y la conexión «sucia» la recibe después la app. Un `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` de una consulta de diagnóstico hizo fallar ~30 min las escrituras (marcar leído, cerrar chats) con «cannot execute UPDATE in a read-only transaction».
- ✅ Para consultas de solo lectura: `BEGIN READ ONLY; …; ROLLBACK;` (alcance de transacción). Si pasa de nuevo: cerrar las conexiones de la app (`pg_terminate_backend`) y `RESET ALL` en la propia antes de soltarla.

#### Reglas duras aprendidas (revisión de velocidad y SEO del 2026-11-16)
- ❌ **NUNCA** dejar una ruta pública dinámica (`/blog/[slug]`, `/servicios/[slug]`, `/ciudad/[slug]`, `/precios/[servicio]`, `/pro/[slug]`) sin `generateStaticParams`: sin él Next la marca `ƒ` y la renderiza en CADA visita (`cache-control: private, no-store`, `x-vercel-cache: MISS`, ~0,4 s de servidor y sin CDN) aunque tenga `revalidate`. Con `generateStaticParams() { return [] }` pasa a ISR (`●`): la primera visita la genera y las demás salen de caché.
- ✅ Tras un deploy el caché queda frío: calentar con `curl` a las URLs de `/sitemap.xml` (278 en 2026-11) antes de medir velocidad.
- ❌ **NUNCA** hacer que el contenido principal de una página pública espere una consulta del navegador tras hidratar (el LCP se va a 6–8 s en PageSpeed móvil). Los datos del servicio van dentro del HTML (`<script id="service-data">`, `lib/services/public-service.ts`) y la API solo refresca.
- ❌ **NUNCA** repetir `h1` ni la descripción en un componente cliente que ya está en el hero del servidor: el duplicado hidratado se vuelve el LCP.
- ✅ PageSpeed con la cuenta de servicio solo acepta el permiso `openid`; la búsqueda web de Anthropic no acepta `country: 'CO'`. Las mediciones de laboratorio varían entre corridas (una misma página salta de 1 s a 7 s de LCP): comparar promedios, no una corrida.
- ✅ Un `PATCH` parcial de `config.channels` al agente de marketing borra cuentas y formatos de los canales omitidos: mandar siempre los tres canales completos.

#### Reglas duras aprendidas (revisión de seguridad de la DB del 2026-12-17)
- ❌ **NUNCA** dejar una tabla nueva de `public` sin RLS: 131 de 132 estaban abiertas y el rol `anon` (clave pública del navegador) podía leer y borrar todo por la API de Supabase.
- ✅ Todo `migrations/*.sql` que cree una tabla termina con `ALTER TABLE "X" ENABLE ROW LEVEL SECURITY;` y sin políticas: la app entra como `postgres` (Prisma) o con la service-role en el servidor, y ambos se saltan RLS. Si algún día el navegador necesita leer una tabla, se le da una política mínima aparte, nunca RLS apagado.
- ✅ El navegador solo usa canales Realtime de tipo *broadcast* (`app/admin/inbox/page.tsx`): ninguna tabla se lee con la clave anon.
- ✅ `lib/prisma-url.ts` agrega `pgbouncer=true` si `DATABASE_URL` usa el pooler en el puerto 6543; las migraciones usan `POSTGRES_URL_NON_POOLING` (5432).

### 4. Dirección de diseño y producto

**Look & feel: estilo Rappi.** Decidido tras research de competidores directos (TaskRabbit, Thumbtack, Angi, IguanaFix, Habitissimo — ninguno usa mapa principal en home services).

- **Catálogo como protagonista**: grid de categorías grandes, cards con imagen, búsqueda hero.
- **Bottom navigation** en mobile (cliente y socio): Inicio / Mis reservas / Chats / Perfil.
- **NO mapas embebidos** (ni Mapbox ni Google Maps Platform). Si se necesita "ver ubicación", deep-link a Google Maps externo.
- **Border-radius generoso** (16-24px cards, rounded-full botones).
- **Tipografía**: Inter (Google Fonts).
- **Paleta**: morado + naranja existente (subir saturación).

**Geolocalización: ligera.**
- GPS auto-fill de dirección al crear booking (`navigator.geolocation` + Nominatim gratis).
- Distancia entre cliente y socio mostrada **como texto** ("a 2.3 km") en cards.
- Matching por proximidad en backend con PostGIS (`ST_DWithin`).
- **NO** mapas interactivos ni tracking en vivo en fase actual.

**Admin** sigue desktop-first con sidebar (eso está bien). **Cliente y socio** son mobile-first puros.

### 5. Arquitectura de paneles
Tres paneles, una DB. Las APIs filtran por `session.user.role`.

- `/dashboard` → CLIENT
- `/partner` → PARTNER
- `/admin` → ADMIN

**Antes de modificar APIs compartidas** (`/api/bookings`, `/api/proposals`, `/api/service-requests`, `/api/payments`, `/api/chats`, `/api/notifications`, `lib/auth.ts`, `prisma/schema.prisma`) → delegar al subagent `panel-impact-reviewer`.

### 6. Credenciales y secretos
- Nunca commitear `.env*`, `PROJECT.md`, `.claude/settings.local.json`, `*.sql`.
- Lectura de `.env*` pide confirmación al usuario (configurado en `permissions.ask`).
- Credenciales de prueba viven en `PROJECT.md` (local).

### 7. Gestión de contexto y tokens

Esta sección define cómo se debe trabajar en cada sesión para **mantener la calidad de las respuestas y controlar costos**. Las violaciones generan respuestas genéricas, instrucciones olvidadas y gastos 10x más altos sin razón.

#### Cómo funciona el contexto

Claude 4.7 tiene ~200K tokens de ventana. **El límite no es el problema — la degradación lo es.**

| Llenado | Calidad |
| ------- | ------- |
| 0-30% | Óptima |
| 30-60% | Sutil "lost in the middle": olvida detalles del medio del historial |
| 60-85% | Notable: ignora instrucciones del principio, repite preguntas, hace cambios fuera de scope |
| 85-100% | Crítica: errores de razonamiento, alucinaciones, ignora reglas de CLAUDE.md |

**Prompt caching** (Anthropic): los primeros bloques estáticos (system prompt + tools + CLAUDE.md + historial) se reutilizan a 90% de descuento, **siempre que el cache esté caliente** (TTL: 5 min sin actividad → se evapora).

Costo de Claude 4.7 (Opus) referencia:
- Input no cacheado: ~$15 / M tokens
- Input cacheado: ~$1.50 / M tokens (10x menos)
- Output: ~$75 / M tokens

Sesión típica sin disciplina: **$3-8 / hora**. Con disciplina: **$0.50-1.50 / hora** y mejor calidad.

#### Síntomas de degradación que el usuario debe vigilar

Cuando empiece a ver alguno de estos en mis respuestas, es señal de **compactar o empezar fresco**:

- Te pregunto algo que ya respondiste hace varios turnos.
- Cito un archivo con nombre ligeramente mal.
- Olvido aplicar una regla dura de este CLAUDE.md.
- Doy respuestas más genéricas que al principio de la sesión.
- "Resumo" sin que me pidas.

#### Reglas duras para el USUARIO

1. **Una sesión = una tarea coherente.** No usar una sola sesión todo el día. Cerrar al terminar Sprint/feature y abrir fresco para el siguiente.
2. **Usar `/clear` al cambiar de tema.** Mantiene memoria y CLAUDE.md, borra historial. Recupera calidad instantáneamente.
3. **Usar `/compact` cuando lleves >50 mensajes** y el siguiente paso esté bien definido. Claude resume conservando lo esencial.
4. **No pegar archivos completos cuando una ruta basta.** "Mira `lib/auth.ts`" en vez de copiar 200 líneas. Yo leo solo lo que necesito.
5. **Plan Mode (`shift+tab`) para tareas grandes.** Yo planifico sin tocar nada, tú apruebas, luego ejecuto. Evita rounds inútiles.
6. **Delegar investigaciones broad a subagents.** "Investiga cómo funciona X en el repo" → pídeme usar `Explore` o un agent específico, no me dejes hacerlo en la sesión principal.
7. **No volver a la misma sesión después de >5 min de inactividad.** El cache murió. Abrir nueva sesión con `/clear` cuesta lo mismo y rinde mejor.

#### Reglas duras para CLAUDE (yo)

1. **Leer mínimo, no maximalista.** `Read offset=X limit=N` para una función específica, no el archivo entero.
2. **Grep/Glob antes de Read.** "¿Dónde está X?" → grep, no abrir 10 archivos a ver.
3. **Subagents para búsquedas broad.** "¿Cómo se usa este símbolo en todo el repo?" → delegar a `Explore` o subagent custom. Su contexto muere con ellos.
4. **No re-leer archivos que acabo de editar.** El `Edit` tool ya garantiza el cambio.
5. **No echo de la pregunta del usuario.** Voy directo a la acción.
6. **Avisar proactivamente al 60% de llenado.** "Llevamos contexto pesado, sugiero `/compact` antes de continuar."
7. **Guardar decisiones a memoria, no al historial.** Decisiones importantes a `~/.claude/projects/.../memory/`, sobreviven entre sesiones.
8. **Tool calls en paralelo cuando son independientes.** 3 cosas independientes (git status + ls + cat) → 1 turno, no 3.
9. **No sugerir tareas tangenciales.** Si el usuario pide X, hago X. No "ya que estoy, te arreglo Y".

#### Señales y acciones rápidas

| Señal | Acción |
| ----- | ------ |
| Sesión > 50 mensajes | `/compact` |
| Cambio de tema/feature | `/clear` o sesión nueva |
| Yo olvido reglas de CLAUDE.md | `/compact` urgente |
| Investigación grande inminente | Delegar a subagent |
| Edición de muchos archivos sin scope claro | Plan Mode primero |
| >5 min de inactividad | Asumir cache frío en próxima |

#### Lo que el USUARIO NO debe hacer

- ❌ Sesión "para todo" toda la semana.
- ❌ Pegar logs gigantes cuando un grep basta.
- ❌ "Léete todo el repo y dime…" en la sesión principal (eso es para subagent).
- ❌ Repetir reglas que ya están en CLAUDE.md (yo las cargo solo).
- ❌ Usar conversación larga para cosas que se resuelven con un slash command.

---

## Tooling disponible

### Subagents (`.claude/agents/`)

| Agente | Cuándo usar |
| ------ | ----------- |
| `db-migration-writer` | Cualquier cambio en `prisma/schema.prisma`. Genera SQL standalone. |
| `panel-impact-reviewer` | Tocas API/auth/schema compartido — verifica impacto en los 3 paneles. |
| `rappi-design-reviewer` | Cambios UI/UX en CLIENT o PARTNER. Revisa contra principios Rappi-style (cards, categorías, bottom nav, sin mapas embebidos). |
| `security-auditor` | Cambios en auth, pagos, KYC, file upload, endpoints sensibles. |
| `supabase-runner` | Lectura read-only de la DB prod (counts, sample, verificación post-migración). |

### Slash commands (`.claude/commands/`)

| Comando | Función |
| ------- | ------- |
| `/deploy-check` | Pre-deploy: type-check + audit + env + drift DB + panel impact. |
| `/new-feature <desc>` | Análisis previo a codear: scope, modelos, APIs, UI, comunicaciones, tests. |
| `/sql-migration <name>` | Genera SQL para Supabase desde diff de schema. |
| `/test-panels` | Smoke Playwright de los 3 paneles. |
| `/rappi-review <route>` | Design review Rappi-style sobre una ruta. |

### Hooks activos

- **Bloqueo automático** de `prisma migrate/db push` y `git push --force`.
- **Aviso** cuando se edita `prisma/schema.prisma` (recordatorio SQL).
- **Aviso** cuando se edita una API compartida (sugiere `panel-impact-reviewer`).
- **Notificación macOS** al terminar tarea (`Stop` hook).

### MCP servers
Lista y guía de instalación en `.claude/MCP_SETUP.md`. **Recomendado agregar**: Supabase MCP (read-only), GitHub MCP, Sentry MCP.

### CI / GitHub Action (template inactivo)
[.claude/templates/github-claude-pr-review.yml](.claude/templates/github-claude-pr-review.yml) — workflow para que Claude revise cada PR automáticamente. **Está fuera de `.github/workflows/` adrede** para que se pueda commitear sin necesidad de un PAT con scope `workflow`.

**Cómo activarlo** (cuando tengas un PAT con scope `workflow`):
1. `mkdir -p .github/workflows && cp .claude/templates/github-claude-pr-review.yml .github/workflows/claude-pr-review.yml`
2. Añade el secret `ANTHROPIC_API_KEY` en GitHub: Settings → Secrets and variables → Actions → New repository secret.
3. `git add .github && git commit -m "ci: activate claude pr review" && git push`

---

## Checklist antes de cerrar cualquier tarea

- [ ] ¿Qué panel(es) afecta? (CLIENT / PARTNER / ADMIN / público)
- [ ] ¿Toca DB? → SQL preparado y entregado (no ejecutado).
- [ ] ¿Toca UI? → probada en `localhost:3000` mobile-first (375×812).
- [ ] `npm run lint` pasa.
- [ ] Si toca API compartida o auth → `panel-impact-reviewer` corrió.
- [ ] Si toca pagos/KYC/upload → `security-auditor` corrió.
- [ ] Si es UI cliente/socio → `rappi-design-reviewer` corrió.
- [ ] Validación final post-deploy en `lohaggo.com` señalada al usuario.

---

## Convenciones

- **Commits**: conventional (`feat(area):`, `fix(area):`, `refactor(area):`). Ver `git log`.
- **No** mezclar dominios de panel en un mismo commit salvo refactor transversal explícito.
- **No** crear documentación nueva (*.md) salvo pedido.
- **No** añadir comentarios obvios al código.
- **Mobile-first** en CLIENT y PARTNER; admin puede ser desktop-first.

---

## Si tienes dudas

1. Consulta `PROJECT.md` (local) para arquitectura detallada.
2. Si la duda persiste, pregunta al usuario antes de actuar — especialmente en cambios destructivos.
