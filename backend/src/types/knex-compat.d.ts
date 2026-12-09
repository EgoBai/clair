declare module 'knex' {
  import knex = require('knex');
  // knex 3.x 用 export = knex，Knex 是其内部 namespace；
  // 在 ESNext + esModuleInterop 下具名导入丢失，这里显式补回。
  export import Knex = knex.Knex;
}
