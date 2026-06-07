const express = require('express');
const { MongoClient } = require('mongodb');
const axios = require('axios');

const app = PatternMatch = express();
app.use(express.json());

const PORT = process.env.PORT || 3003;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017';
const DB_NAME = 'bibliotheque_emprunts';

// Service configurations
const LIVRE_SERVICE = process.env.LIVRE_SERVICE_URL || 'http://localhost:3001';
const MEMBRE_SERVICE = process.env.MEMBRE_SERVICE_URL || 'http://localhost:3002';

let db;

// Connection helper
async function connectDB() {
  try {
    const client = new MongoClient(MONGO_URI);
    await client.connect();
    db = client.db(DB_NAME);
    console.log(`[Emprunt-Service] Connecté à MongoDB : ${DB_NAME}`);
  } catch (err) {
    console.error('[Emprunt-Service] Erreur connexion MongoDB:', err);
    process.exit(1);
  }
}

// Auto-increment sequence generator
async function getNextId(sequenceName) {
  const result = await db.collection('counters').findOneAndUpdate(
    { _id: sequenceName },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after' }
  );
  return result && (result.value ? result.value.seq : result.seq);
}

// Routes

// 1. GET /emprunts/en-cours (Emprunts non retournés)
// Must be defined before GET /emprunts/:id
app.get('/emprunts/en-cours', async (req, res) => {
  try {
    const emprunts = await db.collection('emprunts').find({ retourne: false }).toArray();
    res.json(emprunts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. GET /emprunts/membre/:idMembre (Emprunts d'un membre)
// Must be defined before GET /emprunts/:id
app.get('/emprunts/membre/:idMembre', async (req, res) => {
  try {
    const idMembre = parseInt(req.params.idMembre);
    if (isNaN(idMembre)) {
      return res.status(400).json({ error: 'ID membre invalide' });
    }
    const emprunts = await db.collection('emprunts').find({ idMembre }).toArray();
    res.json(emprunts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. GET /emprunts (Tous les emprunts)
app.get('/emprunts', async (req, res) => {
  try {
    const emprunts = await db.collection('emprunts').find({}).toArray();
    res.json(emprunts);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. GET /emprunts/:id (Un emprunt par son ID)
app.get('/emprunts/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ error: 'ID invalide' });
    }
    const emprunt = await db.collection('emprunts').findOne({ id });
    if (!emprunt) {
      return res.status(404).json({ error: 'Emprunt non trouvé' });
    }
    res.json(emprunt);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. POST /emprunts (Créer un emprunt)
app.post('/emprunts', async (req, res) => {
  try {
    const { idMembre, idLivre } = req.body;
    if (idMembre === undefined || idLivre === undefined) {
      return res.status(400).json({ error: 'Champs obligatoires manquants: idMembre, idLivre' });
    }

    const memberId = parseInt(idMembre);
    const bookId = parseInt(idLivre);
    if (isNaN(memberId) || isNaN(bookId)) {
      return res.status(400).json({ error: 'idMembre et idLivre doivent être des nombres' });
    }

    // 1. Appeler le membre-service pour vérifier si le membre existe et est actif
    let membre;
    try {
      const response = await axios.get(`${MEMBRE_SERVICE}/membres/${memberId}`);
      membre = response.data;
    } catch (err) {
      if (err.response && err.response.status === 404) {
        return res.status(404).json({ error: 'Membre inexistant' });
      }
      return res.status(500).json({ error: `Erreur validation membre: ${err.message}` });
    }

    if (!membre.actif) {
      return res.status(400).json({ error: 'Membre inactif' });
    }

    // 2. Appeler le livre-service pour vérifier si le livre existe et est disponible
    let livre;
    try {
      const response = await axios.get(`${LIVRE_SERVICE}/livres/${bookId}`);
      livre = response.data;
    } catch (err) {
      if (err.response && err.response.status === 404) {
        return res.status(404).json({ error: 'Livre inexistant' });
      }
      return res.status(500).json({ error: `Erreur validation livre: ${err.message}` });
    }

    if (!livre.disponible) {
      return res.status(400).json({ error: 'Livre non disponible' });
    }

    // 3. Créer l'emprunt en base
    const id = await getNextId('emprunt_id');
    const newEmprunt = {
      id,
      idMembre: memberId,
      idLivre: bookId,
      nomMembre: membre.nom,
      titreLivre: livre.titre,
      dateEmprunt: new Date().toISOString(),
      dateRetour: null,
      retourne: false
    };

    await db.collection('emprunts').insertOne(newEmprunt);

    // 4. Appeler le livre-service en PATCH pour passer disponible à false
    try {
      await axios.patch(`${LIVRE_SERVICE}/livres/${bookId}/disponibilite`, { disponible: false });
    } catch (err) {
      // Rollback the inserted loan if book status update fails
      await db.collection('emprunts').deleteOne({ id });
      return res.status(500).json({ error: `Erreur lors de la mise à jour de la disponibilité du livre: ${err.message}` });
    }

    // 5. Retourner l'emprunt créé
    res.status(201).json(newEmprunt);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. PATCH /emprunts/:id/retour (Enregistrer le retour d'un livre)
app.patch('/emprunts/:id/retour', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ error: 'ID invalide' });
    }

    // 6. Retrouver l'emprunt par son ID
    const emprunt = await db.collection('emprunts').findOne({ id });
    if (!emprunt) {
      return res.status(404).json({ error: 'Emprunt non trouvé' });
    }

    // 7. Vérifier que le livre n'a pas déjà été retourné
    if (emprunt.retourne) {
      return res.status(400).json({ error: 'Livre déjà retourné' });
    }

    const dateRetour = new Date().toISOString();

    // 8. Mettre à jour l'emprunt en base
    await db.collection('emprunts').updateOne(
      { id },
      { $set: { retourne: true, dateRetour } }
    );

    // 9. Appeler le livre-service en PATCH pour repasser disponible à true
    try {
      await axios.patch(`${LIVRE_SERVICE}/livres/${emprunt.idLivre}/disponibilite`, { disponible: true });
    } catch (err) {
      // Rollback the database update if book service call fails
      await db.collection('emprunts').updateOne(
        { id },
        { $set: { retourne: false, dateRetour: null } }
      );
      return res.status(500).json({ error: `Erreur lors du retour du livre sur le service livre: ${err.message}` });
    }

    const updatedEmprunt = await db.collection('emprunts').findOne({ id });
    res.json(updatedEmprunt);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. DELETE /emprunts/:id (Supprimer un emprunt)
app.delete('/emprunts/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) {
      return res.status(400).json({ error: 'ID invalide' });
    }
    const result = await db.collection('emprunts').deleteOne({ id });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Emprunt non trouvé' });
    }
    res.json({ message: 'Emprunt supprimé avec succès' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Start Server after connecting to MongoDB
connectDB().then(() => {
  app.listen(PORT, () => {
    console.log(`[Emprunt-Service] En écoute sur le port ${PORT}`);
  });
});
