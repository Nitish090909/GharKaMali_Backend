const { Sequelize } = require('sequelize');
require('dotenv').config();

// DB_DIALECT defaults to mysql (production). 'sqlite' is supported for local
// end-to-end testing without a MySQL server: set DB_DIALECT=sqlite and
// DB_STORAGE=<file path> (defaults to ./gkm-test.sqlite). MySQL-only options
// (timezone, dialectOptions) are skipped for sqlite.
const dialect = process.env.DB_DIALECT || 'mysql';

const sequelize = dialect === 'sqlite'
  ? new Sequelize({
      dialect: 'sqlite',
      storage: process.env.DB_STORAGE || './gkm-test.sqlite',
      logging: false,
      define: {
        timestamps: true,
        underscored: true
      }
    })
  : new Sequelize(
      process.env.DB_NAME || 'gharkamali',
      process.env.DB_USER || 'root',
      process.env.DB_PASSWORD || 'password',
      {
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT) || 3306,
        dialect: 'mysql',
        logging: process.env.NODE_ENV === 'development' ? console.log : false,
        pool: {
          max: 10,
          min: 0,
          acquire: 30000,
          idle: 10000
        },
        dialectOptions: {
          dateStrings: true,
          typeCast: true
        },
        timezone: '+05:30',
        define: {
          timestamps: true,
          underscored: true
        }
      }
    );

module.exports = sequelize;
