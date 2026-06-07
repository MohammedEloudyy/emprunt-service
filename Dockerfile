FROM node:20-alpine

WORKDIR /app

COPY package*.json ./

RUN npm install --prefer-offline --no-audit

COPY . .

EXPOSE 3003

CMD ["npm", "start"]
