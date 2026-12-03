migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('santander_configs')
    if (!col.fields.getByName('gateway_url')) {
      col.fields.add(new TextField({ name: 'gateway_url', required: false, max: 500 }))
    }
    app.save(col)
  },
  (app) => {
    const col = app.findCollectionByNameOrId('santander_configs')
    if (col.fields.getByName('gateway_url')) {
      col.fields.removeByName('gateway_url')
    }
    app.save(col)
  },
)
