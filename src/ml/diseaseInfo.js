/**
 * Care content for each class the leaf-disease model predicts.
 * Keys of CLASSES match ml labels.json (PlantVillage class names) exactly.
 * Doses are typical label rates for home gardens; always tell users to follow the product label.
 */

const CROPS = {
  'Apple': { name: 'Apple', local: 'Seb' },
  'Blueberry': { name: 'Blueberry', local: 'Blueberry' },
  'Cherry_(including_sour)': { name: 'Cherry', local: 'Cherry' },
  'Corn_(maize)': { name: 'Corn (Maize)', local: 'Makka / Bhutta' },
  'Grape': { name: 'Grape', local: 'Angoor' },
  'Orange': { name: 'Citrus (Orange / Lemon)', local: 'Santra / Nimbu' },
  'Peach': { name: 'Peach', local: 'Aadu' },
  'Pepper,_bell': { name: 'Capsicum (Bell pepper)', local: 'Shimla mirch' },
  'Potato': { name: 'Potato', local: 'Aloo' },
  'Raspberry': { name: 'Raspberry', local: 'Raspberry' },
  'Soybean': { name: 'Soybean', local: 'Soyabean' },
  'Squash': { name: 'Squash / Gourd', local: 'Kaddu' },
  'Strawberry': { name: 'Strawberry', local: 'Strawberry' },
  'Tomato': { name: 'Tomato', local: 'Tamatar' },
};

// Generic advice by symptom, used when the plant is not one the model knows
// (roses, hibiscus, money plant…) or when it is unsure which crop disease it is.
const GROUPS = {
  healthy: {
    title: 'Looks healthy',
    type: 'None',
    description: 'No clear signs of disease on this leaf.',
    treatment: { organic: [], chemical: [] },
    prevention: ['Water at the base in the morning, not on the leaves', 'Spray neem oil (5 ml/L + a few drops of liquid soap) every 2–3 weeks as prevention', 'Remove fallen and yellow leaves regularly'],
  },
  leaf_spot: {
    title: 'Leaf spot (fungal or bacterial)',
    type: 'Fungal / Bacterial',
    description: 'Brown, black or dark spots on the leaf, often with a yellow ring. Usually spread by water splashing on leaves and damp weather.',
    treatment: {
      organic: ['Pick off and bin badly spotted leaves (do not compost them)', 'Spray neem oil 5 ml/L + a few drops of liquid soap every 7 days', 'Copper-based spray (Copper oxychloride, e.g. Blitox) 3 g/L'],
      chemical: ['Mancozeb (e.g. Indofil M-45) 2–2.5 g/L, repeat after 10 days'],
    },
    prevention: ['Water the soil, not the leaves', 'Give plants space for air flow', 'Clear fallen leaves from the pot or bed'],
  },
  blight: {
    title: 'Blight (spreading dead patches)',
    type: 'Fungal / Water mould',
    description: 'Large brown or grey patches that spread fast, sometimes with white growth underneath in humid weather. Can kill a plant within days.',
    treatment: {
      organic: ['Remove and bin all affected leaves immediately', 'Copper oxychloride 3 g/L spray on the whole plant'],
      chemical: ['Metalaxyl + Mancozeb (e.g. Ridomil Gold) 2.5 g/L', 'Or Mancozeb 2.5 g/L every 7–10 days'],
    },
    prevention: ['Avoid overhead watering and wet evenings', 'Do not crowd plants', 'Book a gardener visit if more than a few leaves are affected — blight spreads to nearby plants'],
  },
  powdery_mildew: {
    title: 'Powdery mildew',
    type: 'Fungal',
    description: 'White or grey powder on the leaf surface, like flour. Common in dry days with humid nights and on roses, gourds and many flowering plants.',
    treatment: {
      organic: ['Baking soda spray: 1 tsp baking soda + 1 tsp liquid soap in 1 L water, weekly', 'Diluted sour buttermilk (1 part : 9 parts water) spray', 'Neem oil 5 ml/L'],
      chemical: ['Wettable sulphur (e.g. Sulfex) 2 g/L — not in peak afternoon heat', 'Or Hexaconazole (e.g. Contaf) 1 ml/L'],
    },
    prevention: ['More sunlight and air flow', 'Remove the worst leaves', 'Do not over-feed with nitrogen fertiliser'],
  },
  rust: {
    title: 'Rust',
    type: 'Fungal',
    description: 'Orange, yellow or rust-brown raised dots, mostly on the underside of the leaf.',
    treatment: {
      organic: ['Remove affected leaves', 'Neem oil 5 ml/L or wettable sulphur 2 g/L'],
      chemical: ['Propiconazole (e.g. Tilt) 1 ml/L or Hexaconazole 1 ml/L'],
    },
    prevention: ['Keep leaves dry', 'Clear fallen leaves', 'Space plants for air flow'],
  },
  leaf_mold: {
    title: 'Leaf mould',
    type: 'Fungal',
    description: 'Pale yellow patches on top of the leaf with olive-green or grey fuzzy growth underneath. Favoured by high humidity.',
    treatment: {
      organic: ['Remove lower affected leaves', 'Improve ventilation', 'Copper oxychloride 3 g/L'],
      chemical: ['Chlorothalonil (e.g. Kavach) 2 g/L or Mancozeb 2.5 g/L'],
    },
    prevention: ['Reduce humidity and crowding', 'Water in the morning only'],
  },
  viral: {
    title: 'Viral disease',
    type: 'Viral',
    description: 'Mottled light and dark green patches, curled, crinkled or yellowed leaves and stunted growth. Spread by whiteflies, aphids or hands. Viral diseases cannot be cured.',
    treatment: {
      organic: ['Pull out and bin badly affected plants to save the rest', 'Control whiteflies/aphids: yellow sticky traps + neem oil 5 ml/L weekly', 'Wash hands and tools after touching infected plants'],
      chemical: ['For heavy whitefly: Imidacloprid (e.g. Confidor) 0.5 ml/L — the virus itself has no spray cure'],
    },
    prevention: ['Use virus-resistant seed varieties', 'Keep whiteflies and aphids under control', 'Remove weeds around the plants'],
  },
  yellowing: {
    title: 'Yellowing / greening disease',
    type: 'Bacterial (insect-spread)',
    description: 'Blotchy, uneven yellowing of leaves that does not match on both halves of the leaf. In citrus this is greening disease (spread by psyllid insects). Even yellowing can also be a nutrient problem.',
    treatment: {
      organic: ['Remove badly affected branches', 'Control sap-sucking insects with neem oil 5 ml/L', 'Feed with a micronutrient mix (zinc, iron, magnesium) — this helps if the cause is nutrient deficiency'],
      chemical: ['Imidacloprid 0.5 ml/L to control psyllids'],
    },
    prevention: ['Buy certified disease-free saplings', 'Regular feeding with compost and micronutrients'],
  },
  pests: {
    title: 'Pest damage (mites / insects)',
    type: 'Pest',
    description: 'Fine yellow speckles, bronzing or fine webbing on leaves — typically spider mites, which thrive in hot dry weather.',
    treatment: {
      organic: ['Spray the underside of leaves with a strong jet of water', 'Neem oil 5 ml/L + liquid soap every 5–7 days, 3 rounds'],
      chemical: ['Abamectin 0.5 ml/L or Spiromesifen (e.g. Oberon) 0.5 ml/L'],
    },
    prevention: ['Mist plants in hot dry weather', 'Check the underside of leaves weekly'],
  },
};

const d = (crop, disease, group, extra = {}) => ({ crop, disease, group, ...extra });

const CLASSES = {
  'Apple___Apple_scab': d('Apple', 'Apple scab', 'leaf_spot', { symptoms: 'Olive-green to black velvety spots on leaves and fruit.' }),
  'Apple___Black_rot': d('Apple', 'Black rot (frog-eye leaf spot)', 'leaf_spot', { symptoms: 'Purple-edged round spots with tan centres.' }),
  'Apple___Cedar_apple_rust': d('Apple', 'Cedar apple rust', 'rust', { symptoms: 'Bright orange-yellow spots on the upper leaf.' }),
  'Cherry_(including_sour)___Powdery_mildew': d('Cherry_(including_sour)', 'Powdery mildew', 'powdery_mildew'),
  'Corn_(maize)___Cercospora_leaf_spot Gray_leaf_spot': d('Corn_(maize)', 'Grey leaf spot', 'leaf_spot', { symptoms: 'Long, narrow grey-tan rectangles between the leaf veins.' }),
  'Corn_(maize)___Common_rust_': d('Corn_(maize)', 'Common rust', 'rust'),
  'Corn_(maize)___Northern_Leaf_Blight': d('Corn_(maize)', 'Northern leaf blight', 'blight', { symptoms: 'Long cigar-shaped grey-green lesions.' }),
  'Grape___Black_rot': d('Grape', 'Black rot', 'leaf_spot', { symptoms: 'Brown circular spots with dark borders; fruit shrivels into black mummies.' }),
  'Grape___Esca_(Black_Measles)': d('Grape', 'Esca (black measles)', 'leaf_spot', { symptoms: 'Tiger-stripe yellow/brown patches between veins.' }),
  'Grape___Leaf_blight_(Isariopsis_Leaf_Spot)': d('Grape', 'Leaf blight (Isariopsis leaf spot)', 'leaf_spot'),
  'Orange___Haunglongbing_(Citrus_greening)': d('Orange', 'Citrus greening (HLB)', 'yellowing', { symptoms: 'Blotchy yellow mottling, small lopsided bitter fruit.', note: 'No cure — remove infected trees to protect healthy ones. Ask our Plant Doctor to confirm.' }),
  'Peach___Bacterial_spot': d('Peach', 'Bacterial spot', 'leaf_spot', { type: 'Bacterial' }),
  'Pepper,_bell___Bacterial_spot': d('Pepper,_bell', 'Bacterial spot', 'leaf_spot', { type: 'Bacterial', symptoms: 'Small water-soaked spots that turn brown with yellow halos.', extraTreatment: 'Copper oxychloride 3 g/L + Streptocycline 0.1 g/L works better than fungicide alone for bacterial spot.' }),
  'Potato___Early_blight': d('Potato', 'Early blight', 'leaf_spot', { symptoms: 'Brown spots with target-like rings, starting on older lower leaves.' }),
  'Potato___Late_blight': d('Potato', 'Late blight', 'blight', { symptoms: 'Dark water-soaked patches spreading fast; white growth underneath in humid weather.' }),
  'Squash___Powdery_mildew': d('Squash', 'Powdery mildew', 'powdery_mildew'),
  'Strawberry___Leaf_scorch': d('Strawberry', 'Leaf scorch', 'leaf_spot', { symptoms: 'Many small purple spots that merge, leaf edges look burnt.' }),
  'Tomato___Bacterial_spot': d('Tomato', 'Bacterial spot', 'leaf_spot', { type: 'Bacterial', extraTreatment: 'Copper oxychloride 3 g/L + Streptocycline 0.1 g/L works better than fungicide alone for bacterial spot.' }),
  'Tomato___Early_blight': d('Tomato', 'Early blight', 'leaf_spot', { symptoms: 'Brown spots with target-like rings on older lower leaves, leaf turns yellow around them.' }),
  'Tomato___Late_blight': d('Tomato', 'Late blight', 'blight', { symptoms: 'Large dark greasy patches, white mould underneath, spreads very fast in cool wet weather.' }),
  'Tomato___Leaf_Mold': d('Tomato', 'Leaf mould', 'leaf_mold'),
  'Tomato___Septoria_leaf_spot': d('Tomato', 'Septoria leaf spot', 'leaf_spot', { symptoms: 'Many small round spots with dark borders and grey centres.' }),
  'Tomato___Spider_mites Two-spotted_spider_mite': d('Tomato', 'Spider mites', 'pests'),
  'Tomato___Target_Spot': d('Tomato', 'Target spot', 'leaf_spot'),
  'Tomato___Tomato_Yellow_Leaf_Curl_Virus': d('Tomato', 'Yellow leaf curl virus', 'viral', { symptoms: 'Leaves curl upward, small and yellow at the edges; plant is stunted. Spread by whiteflies.' }),
  'Tomato___Tomato_mosaic_virus': d('Tomato', 'Mosaic virus', 'viral', { symptoms: 'Light and dark green mosaic pattern, distorted leaves.' }),
};

module.exports = { CROPS, GROUPS, CLASSES };
