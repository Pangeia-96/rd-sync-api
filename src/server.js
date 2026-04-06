require('dotenv').config()
const express = require('express')
const app = express()
app.use(express.json())

app.get('/', (req, res) => res.json({ status: 'ok', service: 'rd-sync-api' }))

const PORT = process.env.PORT || 3000
app.listen(PORT, () => console.log(`RD Sync API rodando na porta ${PORT}`))
