# Harambee CLI

Toma los registros de beneficiarios de KoboToolbox o de un archivo CSV, los revisa, calcula cuánto le toca a cada quién y **deja listo** un desembolso en la [Stellar Disbursement Platform](https://stellar.org/sdp) (SDP). Después trae de vuelta los resultados de los pagos y construye el informe que piden los donantes.

Harambee nunca le paga a nadie. Se detiene cuando la SDP tiene un desembolso `READY`. Una persona con derechos de aprobación en la SDP lo inicia, y al iniciarlo es cuando empiezan los pagos.

Está construida sobre [`@harambee-aid/core`](https://github.com/harambee-aid/core) y [`@harambee-aid/connectors`](https://github.com/harambee-aid/connectors).

## Instalación

```sh
pnpm add -g @harambee-aid/cli
```

Necesita Node 22.13 o más reciente. Esto instala el comando `harambee`.

## Cómo va una ronda de pagos

```
registrations ──prepare──▶ files to review ──push──▶ staged in the SDP
                                                          │  someone in the SDP starts it
report ◀──sync── payment results ◀────────────────────────┘
   └──sample──▶ people to check on
```

| Comando | Qué hace |
|---|---|
| `harambee prepare --name <batch>` | Lee los registros, los revisa, les pone precio y escribe dos archivos para que los revises |
| `harambee push --name <batch>` | Prepara el lote en la SDP. No paga nada |
| `harambee sync --name <batch>` | Trae los resultados de los pagos desde la SDP. `--write-back` también marca los envíos en Kobo |
| `harambee report --name <batch>` | Imprime un informe de conciliación. `--format csv` y `--output <file>` están disponibles |
| `harambee sample --name <batch> --seed <text> --percent 10` | Elige a personas pagadas para verificarlas, siempre las mismas para la misma semilla |
| `harambee discard --name <batch>` | Descarta un lote preparado que nunca se envió, para que puedas corregir algo y prepararlo de nuevo |

Todos los comandos leen `harambee.yml` en la carpeta actual. Usa `--config <path>` para otro,
o define `HARAMBEE_CONFIG` para cambiar el valor por defecto en toda una terminal.

## Pruébalo sin una SDP

El [mock SDP](https://github.com/harambee-aid/mock-sdp) hace el papel de la SDP real, y la carpeta `examples` tiene seis registros de ejemplo.

En una terminal, inicia el mock:

```sh
git clone https://github.com/harambee-aid/mock-sdp
cd mock-sdp && pnpm install && pnpm build
PORT=8000 MOCK_SDP_API_KEY=SDP_demo pnpm start
```

En otra, desde un clon de este repo:

```sh
export SDP_API_KEY=SDP_demo
harambee --config examples/harambee.demo.yml prepare --name demo
harambee --config examples/harambee.demo.yml push --name demo
```

`prepare` lee los seis registros y prepara a cuatro personas. Deja fuera una repetición de Amina y un número de teléfono que no es un número. `push` las prepara en el mock. Todavía no se paga nada. Ahora haz el papel de la persona que aprueba en la SDP y de la red de pagos:

```sh
ID=$(curl -s -H "Authorization: Bearer SDP_demo" localhost:8000/disbursements | jq -r '.data[0].id')
curl -s -X PATCH localhost:8000/disbursements/$ID/status \
  -H "Authorization: Bearer SDP_demo" -H "Content-Type: application/json" -d '{"status":"STARTED"}'
curl -s -X POST localhost:8000/__mock/settle \
  -H "Authorization: Bearer SDP_demo" -H "Content-Type: application/json" -d '{}'
```

Después trae de vuelta los resultados:

```sh
harambee --config examples/harambee.demo.yml sync --name demo
harambee --config examples/harambee.demo.yml report --name demo
harambee --config examples/harambee.demo.yml sample --name demo --seed first-draw --size 2
```

Para el resto de la documentación, consulta el [README en inglés](../../README.md).
