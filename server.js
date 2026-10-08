const http = require('http')
const port = Number(process.env.PORT || 10000)

http.createServer((req, res) => {
  res.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'})
  res.end('WA bot is running')
}).listen(port, '0.0.0.0', () => {
  console.log(`HTTP server listening on ${port}`)
})

require('./bot.js')
